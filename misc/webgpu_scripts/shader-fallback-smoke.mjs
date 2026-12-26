// What happens to a material whose shader the export lacks while the page
// supplies it, and once it has. The page here has the shaders from a second
// export that does bake them, and hands them out when the test says so:
//
//   reference  the export that bakes them all
//   late       nothing is drawn with a missing shader, and nothing complains;
//              then they arrive, and the picture is the reference's, although
//              the game only draws when it is asked to
//   none       the page has no such shader: the error and the grey material of
//              an export without the fallback
//   off        the page offers no fallback: the same, and no request
//   taa        (Forward+) a feature that needs more variants is switched on
//
// Usage: node shader-fallback-smoke.mjs <mobile|forward_plus> <editor> <template.zip> [output_dir] [release_template.zip]
// For the editor and playwright see missed-shaders-smoke.mjs. The first template
// has to be a debug one; with a release one "late" runs a second time, on that.
// THREADS=1 is for threaded templates.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const [renderer, editor, template, outputArgument, releaseTemplate] = process.argv.slice(2);
if (!template) {
	console.error('usage: node shader-fallback-smoke.mjs <mobile|forward_plus> <editor> <template.zip> [output_dir] [release_template.zip]');
	process.exit(2);
}
const output = path.resolve(outputArgument ?? fs.mkdtempSync(path.join(os.tmpdir(), 'shader-fallback-')));
const project = path.join(output, 'project');
const forwardPlus = renderer === 'forward_plus';

// waits: what is there while the shader is not. "nothing" is the background,
// "other" anything but the reference.
const CELLS = [
	{ name: 'StandardMaterial3D', x: 80, y: 90, waits: 'nothing' },
	{ name: 'spatial shader', x: 240, y: 90, waits: 'nothing' },
	{ name: 'shader changed in use', x: 400, y: 90, waits: 'nothing' },
	{ name: 'canvas_item shader', x: 560, y: 90, waits: 'nothing' },
	{ name: 'next pass', x: 80, y: 270, waits: 'grey' },
	{ name: 'overlay', x: 240, y: 270, waits: 'grey' },
	{ name: 'particles', x: 400, y: 270, waits: 'nothing' },
	{ name: 'reflection probe', x: 320, y: 180, waits: 'other' },
	{ name: 'fog volume', x: 560, y: 270, waits: 'nothing' },
].slice(0, forwardPlus ? 9 : 8);
const BACKGROUND = { x: 320, y: 20 };

let failed = 0;
function check(name, passed, detail) {
	console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 1500)}`}`);
	failed += !passed;
}

function exportProject(name) {
	const directory = path.join(output, name);
	fs.mkdirSync(directory, { recursive: true });
	const run = spawnSync(path.resolve(editor), ['--path', project, '--rendering-method', renderer, '--audio-driver', 'Dummy',
		'--export-debug', 'Web', path.join(directory, 'index.html')], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600000 });
	fs.writeFileSync(path.join(output, `${name}-export.log`), `${run.stdout}${run.stderr}`);
	// An export goes through without any baked shader. Nothing below means a thing then.
	if (/Baking WebGPU shaders requires/.test(`${run.stdout}${run.stderr}`)) {
		console.error(`${name}: no shader was baked, because the editor has no Tint. Set GODOT_TINT_PATH.`);
		process.exit(2);
	}
	check(`${name}: exported`, run.status === 0 && fs.existsSync(path.join(directory, 'index.pck')), `${run.stdout}${run.stderr}`.slice(-800));
	return directory;
}

// The baked files of the project's exports, by the path the engine asks for.
const baked = new Map();
function collectBaked(directory) {
	for (const entry of fs.readdirSync(directory, { recursive: true })) {
		if (entry.endsWith('.webgpu.cache')) {
			baked.set(entry.split(path.sep).slice(-3).join('/'), path.join(directory, entry));
		}
	}
}

// Without the last flag Dawn rounds SwiftShader's texture limit down to 16,
// and a Forward+ export runs the Mobile renderer, whose shaders it lacks.
const FLAGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan',
	'--disable-dawn-features=tiered_adapter_limits'];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

const near = (a, b) => b !== undefined && a.split(',').every((value, i) => Math.abs(value - b.split(',')[i]) <= 6);

// Runs `steps` with a page that is up. mode: how the page supplies shaders.
async function play(name, directory, mode, steps, query = '') {
	const server = http.createServer((request, response) => {
		response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
		response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
		const url = new URL(request.url, 'http://x').pathname;
		const file = url.startsWith('/baked/') ? baked.get(url.slice(7)) ?? '' : path.join(directory, path.basename(url));
		if (fs.existsSync(file)) {
			response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
			fs.createReadStream(file).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
	const browser = await chromium.launch({ args: FLAGS });
	const log = [];
	try {
		const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
		// Errors and what the engine warns of, without the lines that say where.
		page.on('console', (message) => {
			if (!/favicon|404/.test(message.text())) {
				log.push({ type: message.type(), text: message.text() });
			}
		});
		page.on('pageerror', (error) => log.push({ type: 'error', text: `PAGE ERROR ${error}` }));
		await page.addInitScript((supply) => {
			window.asked = [];
			if (supply === 'off') {
				return;
			}
			const opened = new Promise((resolve) => { window.supplyShaders = resolve; });
			window.__godotWebGPUShaderFallback = async function (file) {
				window.asked.push(file);
				if (supply === 'none') {
					return null;
				}
				await opened;
				const response = await fetch(`/baked/${file}`);
				return response.ok ? response.arrayBuffer() : null;
			};
		}, mode);
		await page.goto(`http://127.0.0.1:${server.address().port}/index.html${query}`);

		// The colours of the cells and the whole picture, once it is steady.
		// TAA never stops moving the edges: there only the cells have to be.
		const look = async (stage, wholePicture = true) => {
			let last = null;
			let same = 0;
			let points = [];
			for (const limit = Date.now() + 240000; Date.now() < limit && same < 4;) {
				await page.waitForTimeout(700);
				const shot = await page.screenshot({ timeout: 60000, path: path.join(output, `${name}-${stage}.png`) }).catch(() => null);
				if (!shot || !log.some((line) => line.text.includes('FIXTURE READY'))) {
					continue;
				}
				const now = await page.evaluate(async ({ data, at }) => {
					const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
					const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
					context.drawImage(bitmap, 0, 0);
					return at.map(({ x, y }) => Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3)).join());
				}, { data: shot.toString('base64'), at: [...CELLS, BACKGROUND] });
				// All one colour: still the loading screen.
				const steady = wholePicture ? last && shot.equals(last) : now.every((point, i) => near(point, points[i]));
				same = steady && new Set(now).size > 1 ? same + 1 : 0;
				last = shot;
				points = now;
			}
			check(`${name}: ${stage}: the picture is steady`, same >= 4, log.slice(-10));
			check(`${name}: ${stage}: the renderer is ${renderer}`, !forwardPlus || !log.some((line) => line.text.includes('fallback to the Mobile renderer')), log.slice(0, 10));
			const colors = [...points];
			return { shot: last, background: colors.pop(), colors };
		};
		return await steps({ page, look, log, asked: () => page.evaluate(() => window.asked) });
	} finally {
		fs.writeFileSync(path.join(output, `${name}-console.log`), log.map((line) => `${line.type}: ${line.text}`).join('\n'));
		await browser.close();
		server.close();
	}
}

const complaints = (log) => log.filter((line) => line.type === 'error' || /WARNING|ERROR/.test(line.text)).map((line) => line.text);
const missing = (log) => log.filter((line) => line.text.includes('missing from the baked shader cache'));

fs.rmSync(project, { recursive: true, force: true });
fs.cpSync(path.join(import.meta.dirname, 'shader_fallback_fixture'), project, { recursive: true });
const settings = path.join(project, 'project.godot');
fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('RENDERER', renderer));
const templatePath = path.resolve(template).replaceAll('\\', '/');
fs.writeFileSync(path.join(project, 'export_presets.cfg'), `[preset.0]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""

[preset.0.options]

custom_template/debug="${templatePath}"
custom_template/release="${templatePath}"
variant/extensions_support=false
variant/thread_support=${process.env.THREADS === '1'}
vram_texture_compression/for_desktop=false
vram_texture_compression/for_mobile=false
shader_baker/enabled=true
html/canvas_resize_policy=2
`);

// No fallback. The page's list of misses is what the second export bakes.
const incomplete = exportProject('incomplete');
const off = await play('off', incomplete, 'off', async ({ page, look, log, asked }) => {
	const seen = await look('final');
	check('off: the page is not asked', (await asked()).length === 0);
	// Or "nothing" while a shader waits would not tell its absence from this.
	check('off: a default material stands in and can be seen', [0, 1, 2, 3].every((i) => seen.colors[i] !== seen.background), [seen.colors, seen.background]);
	check('off: every missing shader is an error', missing(log).length > 0 && missing(log).every((line) => line.type === 'error'), complaints(log));
	const listed = await page.evaluate(() => window.__godotWebGPUMissedShaders);
	fs.writeFileSync(path.join(project, 'webgpu_shaders.missed'), JSON.stringify({ version: 1, shaders: listed }));
	return { ...seen, missing: missing(log).length };
});

const complete = exportProject('complete');
collectBaked(path.join(project, '.godot', 'exported'));
const reference = await play('reference', complete, 'off', async ({ look, log }) => {
	const seen = await look('final');
	check('reference: nothing is missed', missing(log).length === 0, missing(log));
	check('reference: every cell is drawn', seen.colors.every((color) => color !== seen.background), [seen.colors, seen.background]);
	return { ...seen, complaints: complaints(log) };
});
const unexpected = (log) => complaints(log).filter((text) => !reference.complaints.includes(text));
CELLS.forEach((cell, i) => {
	check(`reference: ${cell.name} looks different from what stands in for it`, reference.colors[i] !== off.colors[i], reference.colors[i]);
});

const suppliedLate = (name, directory) => play(name, directory, 'late', async ({ page, look, log, asked }) => {
	const before = await look('waiting');
	CELLS.forEach((cell, i) => {
		const passed = cell.waits === 'other' ? before.colors[i] !== reference.colors[i] : before.colors[i] === (cell.waits === 'grey' ? off.colors[4] : before.background);
		check(`${name}: ${cell.name}: ${cell.waits} while it waits`, passed, [before.colors[i], before.background]);
	});
	check(`${name}: no complaint while they wait`, unexpected(log).length === 0, unexpected(log));
	const requests = await asked();
	check(`${name}: each file is asked for once`, requests.length > 0 && new Set(requests).size === requests.length, requests);
	check(`${name}: only shaders of the scene are asked for`, requests.every((file) => baked.has(file)), requests.filter((file) => !baked.has(file)));
	await page.evaluate(() => window.supplyShaders());
	const after = await look('supplied');
	CELLS.forEach((cell, i) => {
		check(`${name}: ${cell.name}: drawn once it is supplied`, after.colors[i] === reference.colors[i], [after.colors[i], reference.colors[i]]);
	});
	check(`${name}: the picture is the one of a complete export`, after.shot !== null && after.shot.equals(reference.shot));
	check(`${name}: no complaint afterwards`, unexpected(log).length === 0, unexpected(log));
	check(`${name}: nothing is asked for again`, (await asked()).length === requests.length, await asked());
}, '?lowpower');
await suppliedLate('late', incomplete);
if (releaseTemplate) {
	// The same pack with the release engine.
	const release = path.join(output, 'release');
	fs.rmSync(release, { recursive: true, force: true });
	fs.cpSync(incomplete, release, { recursive: true });
	for (const extension of ['js', 'wasm']) {
		const file = spawnSync('unzip', ['-p', path.resolve(releaseTemplate), `godot.${extension}`], { maxBuffer: 1 << 28 });
		check(`release: godot.${extension} is in the template`, file.status === 0 && file.stdout.length > 0, String(file.stderr));
		fs.writeFileSync(path.join(release, `index.${extension}`), file.stdout);
	}
	await suppliedLate('release', release);
}

await play('none', incomplete, 'none', async ({ look, log, asked }) => {
	const seen = await look('final');
	check('none: the picture is the one without a fallback', seen.colors.join() === off.colors.join(), [seen.colors, off.colors]);
	check('none: the errors are the ones without a fallback', missing(log).length === off.missing && missing(log).every((line) => line.type === 'error'), missing(log));
	const requests = await asked();
	check('none: each file is asked for once', requests.length > 0 && new Set(requests).size === requests.length, requests);
});

if (forwardPlus) {
	await play('taa', incomplete, 'late', async ({ page, look, log, asked }) => {
		await page.waitForFunction(() => window.asked.length > 0, null, { timeout: 120000 });
		await page.evaluate(() => window.supplyShaders());
		const seen = await look('final', false);
		CELLS.forEach((cell, i) => {
			check(`taa: ${cell.name} is drawn`, near(seen.colors[i], reference.colors[i]), [seen.colors[i], reference.colors[i]]);
		});
		check('taa: a further group was asked for', new Set((await asked()).map((file) => file.split('/')[1])).size > 1);
		check('taa: no complaint', unexpected(log).length === 0, unexpected(log));
	}, '?taa');
}

console.log(failed ? `shader fallback: ${failed} check(s) FAILED, see ${output}` : 'shader fallback: OK');
process.exit(failed ? 1 : 0);
