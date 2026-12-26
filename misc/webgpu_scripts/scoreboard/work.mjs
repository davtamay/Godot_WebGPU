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

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareScenes, compareWork, metricsOf } from './compare-work.mjs';
import { ENGINES, METHODS, PLAYCANVAS, addressOf, exportPack, fetchPlayCanvas, here, sceneName, serve, unpackTemplate } from './kit.mjs';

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
const output = path.resolve(options.output ?? fs.mkdtempSync(path.join(os.tmpdir(), 'scoreboard-')));
fs.mkdirSync(output, { recursive: true });
const baselineFile = path.join(here, 'work-baseline.json');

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
if (options.editor) {
	await Promise.all(METHODS.map((method) => exportPack(path.resolve(options.editor), method, output)));
}
if (!options.template) {
	console.log(`The packs are in ${output}`);
	process.exit(0);
}
const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const packs = path.resolve(options.packs ?? output);
const template = await unpackTemplate(path.resolve(options.template), output);
const { server, port } = await serve({ builds: { current: { template, packs } }, playcanvas: await fetchPlayCanvas(output), instrument: 'probe.js' });
const base = `http://127.0.0.1:${port}`;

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
		await page.goto(`${base}${addressOf(engine)}?n=${scene.n}&unique=${scene.unique}&moving=${scene.moving}${QUERY[engine]}${drawn ? '' : '&dry'}`);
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
	const { worse, better } = compareWork(Object.fromEntries(Object.entries(all).filter(([name]) => !options.only || ran.has(name))), current);
	failures.push(...worse);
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
