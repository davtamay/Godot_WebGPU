// Counts what a frame of the scoreboard scene costs in calls, draws, uploads and
// memory, in this engine and in PlayCanvas, and fails when this engine needs
// more than work-baseline.json says. See docs/webgpu-scoreboard.md.
//
// Usage: node work.mjs --template <release_template.zip> (--editor <editor> | --packs <dir>)
//                      [--output <dir>] [--only <text>] [--jobs <n>] [--dry] [--update]
//   --packs   mobile.pck and forward_plus.pck, exported by --editor before
//             (they are left in the output directory)
//   --only    the cases whose name contains the text; the others are not missed
//   Without --template it only exports.
//   --dry     no pictures at all: the same counts in a fraction of the time
//   --update  write the counts to work-baseline.json
//
// Exporting needs Tint (GODOT_TINT_PATH, or tint beside the editor) and a display
// with Vulkan (without a screen: xvfb-run -a node ...). Run from a directory
// whose node_modules provides `playwright`. The pictures are drawn in software:
// how long it takes says nothing about the engines.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareScenes, compareWork, metricsOf } from './compare-work.mjs';

const { values: options } = parseArgs({ options: {
	template: { type: 'string' }, editor: { type: 'string' }, packs: { type: 'string' }, output: { type: 'string' },
	only: { type: 'string', default: '' }, jobs: { type: 'string' }, dry: { type: 'boolean', default: false }, update: { type: 'boolean', default: false },
} });
if (!options.editor === !options.packs || !(options.template || options.editor)) {
	console.error('usage: node work.mjs --template <release_template.zip> (--editor <editor> | --packs <dir>) [--output <dir>] [--only <text>] [--jobs <n>] [--dry] [--update]');
	process.exit(2);
}
if (options.update && options.only) {
	console.error('--update needs every case');
	process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(options.output ?? fs.mkdtempSync(path.join(os.tmpdir(), 'scoreboard-')));
fs.mkdirSync(output, { recursive: true });
const baselineFile = path.join(here, 'work-baseline.json');

const PLAYCANVAS = '2.25.0';
const PLAYCANVAS_INTEGRITY = 'sha512-NTZk9uXrWul3pWalhOMMtjHAAFYiRh87Wu0pDnHJa6Q0K6RfhFD4ApZZ6IahXbqVRot2tijA3kEr0MfYmulfZg==';
const VIEWPORT = { width: 320, height: 180 };
const CASE_TIMEOUT_MS = 240000;
// Pictures differ in lighting model, shadow filter and tone curve. A missing
// light, shadow or object differs by far more.
const MAX_PICTURE_DIFFERENCE = 30;
// Without the last flag Dawn rounds SwiftShader's texture limit down to 16, too
// few for Forward+.
const FLAGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan',
	'--disable-dawn-features=tiered_adapter_limits'];
// The driver chooses how to draw by the GPU. Mobile counts what a phone runs,
// Forward+ what a desktop runs. Compiling pipelines ahead would only take time.
const QUERY = { mobile: '&noindirect&nowarm', forward_plus: '&indirect&nowarm', playcanvas: '' };

// SwiftShader lacks the texture formats of two SDFGI shaders, so the driver leaves
// them out (see _wgpu_storage_decl_supported_by_device), and the engine complains.
// The scene has no SDFGI. This many of each line, not one more.
const EXPECTED = { mobile: {}, playcanvas: {}, forward_plus: {
	'ERROR: Condition "!shader_id" is true. Returning: RID()': 2,
	'   at: shader_create_from_bytecode_with_samplers': 2,
	'ERROR: Shader language is not supported.': 2,
	'   at: shader_compile_spirv_from_source': 2,
	'ERROR: Error compiling Compute  shader.': 2,
	'ERROR: \n': 2,
	'   at: compile_stages': 4,
	"ERROR: Shader 'SdfgiDirectLightShaderRD' variant 1 is missing": 1,
	"ERROR: Shader 'SdfgiDirectLightShaderRD' variant 3 is missing": 1,
	'   at: _compile_variant': 2,
	'ERROR: Parameter "shader" is null.': 2,
	'   at: compute_pipeline_create': 2,
} };

// Software takes over a minute to draw even a small one. One shows that the engines
// draw the same; the others are only encoded.
const SCENES = [
	{ n: 500, unique: 0, moving: 0, draw: true },
	{ n: 500, unique: 1, moving: 0 },
	{ n: 500, unique: 1, moving: 1 },
	{ n: 2000, unique: 1, moving: 0 },
	{ n: 4000, unique: 0, moving: 0 },
	{ n: 4000, unique: 1, moving: 0 },
	{ n: 4000, unique: 1, moving: 1 },
];
const ENGINES = ['mobile', 'forward_plus', 'playcanvas'];
const sceneName = (s) => `${s.n}-${s.unique ? 'unique' : 'shared'}-${s.moving ? 'moving' : 'still'}`;

function run(command, args, settings) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...settings });
		let log = '';
		child.stdout.on('data', (data) => { log += data; });
		child.stderr.on('data', (data) => { log += data; });
		child.on('error', reject);
		child.on('close', (code) => (code === 0 ? resolve(log) : reject(new Error(`${command} ${args.join(' ')} failed (${code}): ${log.slice(-3000)}`))));
	});
}

async function fetchPlayCanvas() {
	const directory = path.join(output, `playcanvas-${PLAYCANVAS}`);
	const file = path.join(directory, 'package', 'build', 'playcanvas.min.mjs');
	if (!fs.existsSync(file)) {
		fs.mkdirSync(directory, { recursive: true });
		await run('npm', ['pack', `playcanvas@${PLAYCANVAS}`, '--silent'], { cwd: directory, shell: process.platform === 'win32' });
		const archive = `playcanvas-${PLAYCANVAS}.tgz`;
		const integrity = 'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(path.join(directory, archive))).digest('base64');
		if (integrity !== PLAYCANVAS_INTEGRITY) {
			throw new Error(`playcanvas ${PLAYCANVAS} has the hash ${integrity}`);
		}
		await run('tar', ['-xzf', archive, 'package/build/playcanvas.min.mjs'], { cwd: directory });
	}
	return file;
}

async function exportPack(method) {
	const project = path.join(output, `project-${method}`);
	fs.rmSync(project, { recursive: true, force: true });
	fs.cpSync(path.join(here, 'godot'), project, { recursive: true, filter: (file) => path.basename(file) !== '.godot' });
	const settings = path.join(project, 'project.godot');
	fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('"mobile"', `"${method}"`));
	const pack = path.join(output, `${method}.pck`);
	fs.rmSync(pack, { force: true });
	await run(path.resolve(options.editor), ['--headless', '--path', project, '--import']);
	const log = await run(path.resolve(options.editor), ['--path', project, '--export-pack', 'Web', pack,
		'--rendering-method', method, '--rendering-driver', 'vulkan', '--verbose']);
	fs.writeFileSync(path.join(output, `${method}-export.log`), log);
	if (!fs.existsSync(pack)) {
		throw new Error(`The ${method} export made no pack: ${log.slice(-3000)}`);
	}
}

if (options.editor) {
	await Promise.all(ENGINES.slice(0, 2).map(exportPack));
}
if (!options.template) {
	console.log(`The packs are in ${output}`);
	process.exit(0);
}
const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const packs = path.resolve(options.packs ?? output);
const template = path.join(output, 'template');
fs.rmSync(template, { recursive: true, force: true });
fs.mkdirSync(template);
await (process.platform === 'win32' ? run('tar', ['-xf', path.resolve(options.template), '-C', template])
	: run('unzip', ['-q', path.resolve(options.template), '-d', template]));

const godotPage = (method) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Scoreboard: Godot</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000 } canvas { display: block; outline: none }</style>
<script src="/probe.js"></script>
</head>
<body>
<canvas id="canvas"></canvas>
<script src="/template/godot.js"></script>
<script>
new Engine({ canvasResizePolicy: 2, experimentalWebGPU: true, fileSizes: ${JSON.stringify({ '/template/godot.wasm': fs.statSync(path.join(template, 'godot.wasm')).size, [`/packs/${method}.pck`]: fs.statSync(path.join(packs, `${method}.pck`)).size })} })
	.startGame({ executable: '/template/godot', mainPack: '/packs/${method}.pck', onExit: (code) => scoreboard.errors.push('The engine quit with ' + code) })
	.catch((e) => scoreboard.errors.push('startGame failed: ' + e));
</script>
</body>
</html>`;

const playcanvas = await fetchPlayCanvas();
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const FILES = {
	'/probe.js': path.join(here, 'probe.js'),
	'/scene.json': path.join(here, 'godot', 'scene.json'),
	'/playcanvas/index.html': path.join(here, 'playcanvas', 'index.html'),
	'/playcanvas/scene.js': path.join(here, 'playcanvas', 'scene.js'),
	'/playcanvas/playcanvas.mjs': playcanvas,
};
for (const file of fs.readdirSync(template)) {
	FILES[`/template/${file}`] = path.join(template, file);
}
for (const method of ENGINES.slice(0, 2)) {
	FILES[`/packs/${method}.pck`] = path.join(packs, `${method}.pck`);
}
const server = http.createServer((request, response) => {
	const name = new URL(request.url, 'http://x').pathname;
	const method = name.match(/^\/godot\/(mobile|forward_plus)\/index\.html$/)?.[1];
	response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
	response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
	if (method) {
		response.writeHead(200, { 'Content-Type': 'text/html' }).end(godotPage(method));
	} else if (name === '/favicon.ico') {
		response.writeHead(204).end();
	} else if (FILES[name]) {
		response.writeHead(200, { 'Content-Type': TYPES[path.extname(name)] ?? 'application/octet-stream' });
		fs.createReadStream(FILES[name]).pipe(response);
	} else {
		response.writeHead(404).end();
	}
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function play(engine, scene) {
	const name = `${engine}/${sceneName(scene)}`;
	const started = Date.now();
	const browser = await chromium.launch({ args: FLAGS });
	const drawn = scene.draw && !options.dry;
	const problems = [];
	const log = [];
	const expected = { ...EXPECTED[engine] };
	let state = {};
	let picture = null;
	try {
		const page = await browser.newPage({ viewport: VIEWPORT });
		// An error fails the case, so there is no need to wait for its end.
		const failed = new Promise((resolve) => page.on('console', (m) => {
			log.push(`${((Date.now() - started) / 1000).toFixed(1)} ${m.type()}: ${m.text()}`);
			const known = m.type() === 'error' && Object.keys(expected).find((line) => expected[line] > 0 && `${m.text()}\n`.startsWith(line));
			if (known) {
				expected[known] -= 1;
			} else if (m.type() === 'error') {
				problems.push(m.text().slice(0, 500));
				setTimeout(resolve, 2000);
			}
		}));
		const address = engine === 'playcanvas' ? '/playcanvas/index.html' : `/godot/${engine}/index.html`;
		await page.goto(`${base}${address}?n=${scene.n}&unique=${scene.unique}&moving=${scene.moving}${QUERY[engine]}${drawn ? '' : '&dry'}`);
		await Promise.race([failed, page.waitForFunction(() => window.scoreboard.done || window.scoreboard.errors.length, null, { timeout: CASE_TIMEOUT_MS, polling: 200 })
			.catch(() => problems.push(`not done after ${CASE_TIMEOUT_MS / 1000} s`))]);
		state = await page.evaluate(() => ({ info: scoreboard.info, result: scoreboard.result, errors: scoreboard.errors }));
		problems.push(...state.errors);
		if (drawn) {
			const image = await page.screenshot({ path: path.join(output, `${name.replace('/', '-')}.png`) });
			// Averages of 10 by 10 pixels: edges and noise do not count.
			picture = await page.evaluate(async (data) => {
				const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
				const small = new OffscreenCanvas(bitmap.width / 10, bitmap.height / 10).getContext('2d');
				small.imageSmoothingQuality = 'high';
				small.drawImage(bitmap, 0, 0, small.canvas.width, small.canvas.height);
				return [...small.getImageData(0, 0, small.canvas.width, small.canvas.height).data].filter((_, i) => i % 4 !== 3);
			}, image.toString('base64'));
		}
	} catch (e) {
		problems.push(String(e));
	} finally {
		await browser.close();
	}
	fs.writeFileSync(path.join(output, `${name.replace('/', '-')}.log`), log.join('\n'));
	problems.splice(8); // The first say what is wrong.
	if (!state.result && !problems.length) {
		problems.push('no result');
	}
	console.log(`${problems.length ? 'FAIL' : 'ran '}  ${name}  ${((Date.now() - started) / 1000).toFixed(0)} s${problems.map((p) => `\n      ${p}`).join('')}`);
	return { name, engine, scene: sceneName(scene), info: state.info, result: state.result, problems, picture };
}

const cases = SCENES.flatMap((scene) => ENGINES.map((engine) => ({ engine, scene })))
	.filter(({ engine, scene }) => `${engine}/${sceneName(scene)}`.includes(options.only))
	.sort((a, b) => b.scene.n - a.scene.n);
const results = [];
const jobs = Number(options.jobs ?? Math.max(1, Math.floor(os.availableParallelism() / 2)));
await Promise.all(Array.from({ length: jobs }, async () => {
	while (cases.length) {
		const { engine, scene } = cases.shift();
		results.push(await play(engine, scene));
	}
}));
server.close();

const failures = results.flatMap((r) => r.problems.map((p) => `${r.name}: ${p}`));
const good = results.filter((r) => !r.problems.length);
for (const godot of good.filter((r) => r.engine !== 'playcanvas')) {
	const other = good.find((r) => r.engine === 'playcanvas' && r.scene === godot.scene);
	if (other) {
		failures.push(...compareScenes(godot, other).map((p) => `${godot.name} is not PlayCanvas's scene: ${p}`));
		if (!godot.picture || !other.picture) {
			continue;
		}
		godot.picture_difference = Math.round(godot.picture.reduce((sum, v, i) => sum + Math.abs(v - other.picture[i]), 0) / godot.picture.length * 10) / 10;
		if (godot.picture_difference > MAX_PICTURE_DIFFERENCE) {
			failures.push(`${godot.name} looks unlike PlayCanvas's: ${godot.picture_difference} of 255`);
		}
	}
}

const current = Object.fromEntries(good.filter((r) => r.engine !== 'playcanvas').map((r) => [r.name, metricsOf(r.result)]).sort(([a], [b]) => a.localeCompare(b)));
if (options.update && !failures.length) {
	fs.writeFileSync(baselineFile, JSON.stringify(current, null, '\t') + '\n');
	console.log('Wrote work-baseline.json');
} else if (!options.update) {
	const all = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
	const ran = new Set(results.map((r) => r.name));
	const { worse, better, unstable } = compareWork(Object.fromEntries(Object.entries(all).filter(([name]) => !options.only || ran.has(name))), current);
	failures.push(...worse);
	if (unstable.length) {
		console.log(`\nNot judged, as it differs from run to run (see compare-work.mjs):\n  ${unstable.join('\n  ')}`);
	}
	if (better.length) {
		console.log(`\nLess work than the baseline. Record it with --update:\n  ${better.join('\n  ')}`);
	}
}

const COLUMNS = ['calls', 'draws', 'draws_encoded', 'passes', 'upload_bytes', 'bind_groups_created', 'buffer_bytes', 'texture_bytes'];
const rows = results.sort((a, b) => a.scene.localeCompare(b.scene, 'en', { numeric: true }) || a.engine.localeCompare(b.engine))
	.map((r) => [r.scene, r.engine, ...COLUMNS.map((c) => (r.result ? metricsOf(r.result)[c].toLocaleString('en') : '-')), r.picture_difference ?? '']);
const table = [['Scene', 'Engine', ...COLUMNS.map((c) => c.replaceAll('_', ' ')), 'picture'], Array(COLUMNS.length + 3).fill('---'), ...rows]
	.map((row) => `| ${row.join(' | ')} |`).join('\n');
fs.writeFileSync(path.join(output, 'work.md'), `${table}\n`);
fs.writeFileSync(path.join(output, 'work.json'), JSON.stringify({ playcanvas: PLAYCANVAS, failures, results: results.map(({ picture, ...r }) => r) }, null, '\t'));
console.log(`\n${table}\n\n${failures.length ? `scoreboard work: ${failures.length} failure(s)\n  ${failures.join('\n  ')}` : 'scoreboard work: OK'}\nEverything is in ${output}`);
process.exit(failures.length ? 1 : 0);
