// The loop that turns a shader missed in testing into a baked one, end to end:
//
//   1. A debug export of missed_shaders_fixture, whose materials all are made
//      at run time, reports each of them and offers the list as a file.
//   2. With that file in the project, the next debug export bakes them: every
//      square has its colour and nothing is missed. An entry that is no longer
//      valid is named and does not stop the export.
//   3. A list saved after a further miss still has what the first one fixed.
//   4. A release export bakes the list too, and does not ship it.
//
// Usage: node missed-shaders-smoke.mjs <editor> <debug_template.zip> <release_template.zip> [output_dir]
// The editor needs Tint (GODOT_TINT_PATH, or tint beside it) and a display with
// Vulkan (on Linux without a screen: xvfb-run -a node ...). Run from a directory
// whose node_modules provides `playwright`. THREADS=1 is for threaded templates.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const [editor, debugTemplate, releaseTemplate, outputArgument] = process.argv.slice(2);
if (!releaseTemplate) {
	console.error('usage: node missed-shaders-smoke.mjs <editor> <debug_template.zip> <release_template.zip> [output_dir]');
	process.exit(2);
}
const output = path.resolve(outputArgument ?? fs.mkdtempSync(path.join(os.tmpdir(), 'missed-shaders-')));
const threads = process.env.THREADS === '1';
const project = path.join(output, 'project');
const list = path.join(project, 'webgpu_shaders.missed');

const SQUARES = [
	{ name: 'StandardMaterial3D', x: 80, color: [255, 0, 0] },
	{ name: 'Shader made in code', x: 240, color: [0, 255, 0] },
	{ name: 'Shader changed while in use', x: 400, color: [0, 0, 255] },
	{ name: 'canvas_item shader', x: 560, color: [255, 255, 0] },
];

let failed = 0;
function check(name, passed, detail) {
	console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 1500)}`}`);
	failed += !passed;
}

function exportProject(name, release) {
	const directory = path.join(output, name);
	fs.mkdirSync(directory, { recursive: true });
	const run = spawnSync(path.resolve(editor), ['--path', project, '--rendering-method', 'mobile', '--audio-driver', 'Dummy',
		release ? '--export-release' : '--export-debug', 'Web', path.join(directory, 'index.html')], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600000 });
	const log = `${run.stdout}${run.stderr}`;
	fs.writeFileSync(path.join(output, `${name}-export.log`), log);
	check(`${name}: exported`, run.status === 0 && fs.existsSync(path.join(directory, 'index.pck')), log.slice(-800));
	return { directory, log };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

async function play(name, directory, query = '') {
	const server = http.createServer((request, response) => {
		response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
		response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
		const file = path.join(directory, path.basename(new URL(request.url, 'http://x').pathname) || 'index.html');
		if (fs.existsSync(file)) {
			response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
			fs.createReadStream(file).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
	const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan'] });
	try {
		const page = await browser.newPage({ viewport: { width: 640, height: 360 }, acceptDownloads: true });
		const log = [];
		page.on('console', (message) => log.push(message.text()));
		page.on('pageerror', (error) => log.push(`PAGE ERROR ${error}`));
		await page.goto(`http://127.0.0.1:${server.address().port}/index.html${query}`);
		// Until the picture has stopped changing after the scene is up.
		let colors = [];
		let same = 0;
		for (const limit = Date.now() + 120000; Date.now() < limit && same < 4;) {
			await page.waitForTimeout(1000);
			const shot = await page.screenshot({ timeout: 60000, path: path.join(output, `${name}.png`) }).catch(() => null);
			if (!shot || !log.some((line) => line.includes('FIXTURE READY'))) {
				continue;
			}
			const now = await page.evaluate(async ({ data, xs }) => {
				const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
				context.drawImage(bitmap, 0, 0);
				return xs.map((x) => Array.from(context.getImageData(x, 180, 1, 1).data.slice(0, 3)));
			}, { data: shot.toString('base64'), xs: SQUARES.map((square) => square.x) });
			same = JSON.stringify(now) === JSON.stringify(colors) ? same + 1 : 0;
			colors = now;
		}
		let file = null;
		if (await page.evaluate(() => typeof window.__godotWebGPUSaveMissedShaders === 'function')) {
			const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.__godotWebGPUSaveMissedShaders())]);
			file = { name: download.suggestedFilename(), text: fs.readFileSync(await download.path(), 'utf8') };
		}
		fs.writeFileSync(path.join(output, `${name}-console.log`), log.join('\n'));
		return { colors, settled: same >= 4, file, log, missed: log.filter((line) => line.includes('missing from the baked shader cache')) };
	} finally {
		await browser.close();
		server.close();
	}
}

const near = (a, b) => a !== undefined && a.every((value, i) => Math.abs(value - b[i]) <= 3);
function checkSquares(name, run) {
	check(`${name}: scene is up`, run.settled, run.log.slice(-10));
	for (const [i, square] of SQUARES.entries()) {
		check(`${name}: ${square.name} is drawn`, near(run.colors[i], square.color), run.colors[i]);
	}
	check(`${name}: nothing is missed`, run.missed.length === 0, run.missed);
}

fs.rmSync(project, { recursive: true, force: true });
fs.cpSync(path.join(import.meta.dirname, 'missed_shaders_fixture'), project, { recursive: true });
fs.writeFileSync(path.join(project, 'export_presets.cfg'), `[preset.0]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""

[preset.0.options]

custom_template/debug="${path.resolve(debugTemplate).replaceAll('\\', '/')}"
custom_template/release="${path.resolve(releaseTemplate).replaceAll('\\', '/')}"
variant/extensions_support=false
variant/thread_support=${threads}
vram_texture_compression/for_desktop=false
vram_texture_compression/for_mobile=false
shader_baker/enabled=true
shader_baker/missing_shaders=0
html/canvas_resize_policy=2
`);

// 1. The misses are reported and listed.
const first = await play('first', exportProject('first', false).directory);
check('first: scene is up', first.settled, first.log.slice(-10));
check('first: no square has its colour', !SQUARES.some((square, i) => near(first.colors[i], square.color)), first.colors);
const listed = first.file ? JSON.parse(first.file.text).shaders : [];
check('first: the page offers webgpu_shaders.missed', first.file?.name === 'webgpu_shaders.missed');
const expected = [/shader_type spatial;[^]*uniform/, /ALBEDO = vec3\(0\.0, 1\.0, 0\.0\)/, /ALBEDO = vec3\(0\.0, 0\.0, 1\.0\)/, /shader_type canvas_item/];
check('first: the list has exactly the scene\'s shaders', listed.length === expected.length && expected.every((code) => listed.some((entry) => code.test(entry.code))), listed);
check('first: each is reported once', first.missed.length === expected.length, first.missed);

// 2. The next export bakes them, whatever else is in the list.
const saved = JSON.parse(first.file.text);
saved.shaders.push({ renderer: 'mobile', path: '', code: 'shader_type spatial;\nvoid fragment() { ALBEDO = no_such_name; }\n' });
fs.writeFileSync(list, JSON.stringify(saved));
const secondExport = exportProject('second', false);
check('second: the invalid entry is named', secondExport.log.includes('a recorded shader is not valid') && secondExport.log.includes('no_such_name'), secondExport.log.slice(-800));
checkSquares('second', await play('second', secondExport.directory));

// 3. A new list continues the shipped one. The project remembers what it baked
// before and would export it again, listed or not.
fs.rmSync(path.join(project, '.godot', 'exported'), { recursive: true, force: true });
saved.shaders = saved.shaders.filter((entry) => !/canvas_item/.test(entry.code) && !/no_such_name/.test(entry.code));
fs.writeFileSync(list, JSON.stringify(saved));
const third = await play('third', exportProject('third', false).directory);
check('third: only the new shader is reported', third.missed.length === 1 && /canvas/i.test(third.missed[0]), third.missed);
check('third: the list still has the others', third.file !== null && JSON.parse(third.file.text).shaders.length === expected.length, third.file?.text);

// 4. Release.
fs.writeFileSync(list, first.file.text);
const releaseExport = exportProject('release', true);
checkSquares('release', await play('release', releaseExport.directory));
check('release: the list is not shipped', !fs.readFileSync(path.join(releaseExport.directory, 'index.pck')).includes('webgpu_shaders.missed'));
check('debug: the list is shipped', fs.readFileSync(path.join(secondExport.directory, 'index.pck')).includes('webgpu_shaders.missed'));

console.log(failed ? `missed shaders: ${failed} check(s) FAILED, see ${output}` : 'missed shaders: OK');
process.exit(failed ? 1 : 0);
