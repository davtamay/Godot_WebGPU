// What happens to a material whose shader the export lacks while the page
// supplies it, and once it has. First with a page that has the shaders from a
// second export that does bake them, and hands them out when the test says so:
//
//   reference  the export that bakes them all
//   late       nothing is drawn with a missing shader, and nothing complains;
//              then they arrive, and the picture is the reference's, although
//              the game only draws when it is asked to
//   none       the page has no such shader: the error and the grey material of
//              an export without the fallback
//   off        the page offers no fallback: the same, and no request
//   shadow     the same as "late" for a lit object and its shadow, which come
//              from two variants
//   swap       a sky changes and a multimesh appears while pipelines compile
//              in the background: the old sky and its light stay, no instance is
//              drawn at the node, and nothing compiles next to those pipelines
//   taa        (Forward+) a feature that needs more variants is switched on
//
// Then with the shader module, as an export with
// shader_baker/missing_shaders has it (needs GODOT_SHADER_MODULE_PATH, or the
// module next to the editor; see shader_module/build.sh):
//
//   compiled   the picture is the reference's, and so is the one of the shadow
//   stored     so it is on the next visit, without the module
//   unneeded   an export that lacks nothing does not download the module
//   absent, broken, stuck, crashing
//              the module is not there, is damaged, never loads, or fails at
//              each shader: as "none"
//
// Usage: node shader-fallback-smoke.mjs <mobile|forward_plus> <editor> <template.zip> [output_dir] [release_template.zip]
// For the editor and playwright see missed-shaders-smoke.mjs. The first template
// has to be a debug one; with a release one "late" and "compiled" run a second
// time, on that. THREADS=1 is for threaded templates, and
// JOBS says how many pages play at a time.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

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
// The renderer would otherwise compile some 40 pipelines the scene never uses,
// which takes a minute on a processor.
const SHADOW_QUERY = '?shadow&nowarm';
const SHADOW_CELLS = [{ name: 'lit object', x: 209, y: 180 }, { name: 'its shadow', x: 411, y: 180 }];

const SWAP_CELLS = [{ name: 'node of the multimesh', x: 80, y: 90 }, { name: 'its instance', x: 560, y: 90 }, { name: 'mirror', x: 320, y: 180 }, { name: 'square', x: 80, y: 270 }];

// The scenarios after the reference pictures. Each page draws on the processor,
// so only a few run at a time.
const scenarios = [];
async function runScenarios(limit) {
	const work = async () => {
		while (scenarios.length) {
			await scenarios.shift()();
		}
	};
	await Promise.all(Array.from({ length: limit }, work));
}

let failed = 0;
function check(name, passed, detail) {
	console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 1500)}`}`);
	failed += !passed;
}

function exportProject(name, compileMissing = false) {
	writePreset(compileMissing);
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
	if (compileMissing && !fs.existsSync(path.join(directory, 'index.shader_module.wasm'))) {
		console.error(`${name}: ${/.*shader module.*/.exec(`${run.stdout}${run.stderr}`)?.[0] ?? 'the export has no shader module'}`);
		process.exit(2);
	}
	check(`${name}: exported`, run.status === 0 && fs.existsSync(path.join(directory, 'index.pck')), `${run.stdout}${run.stderr}`.slice(-800));
	return directory;
}

// The baked files of the project's exports, by the path the engine looks for.
// It asks for "<path>#<index>", one shader variant of the file.
const baked = new Map();
function collectBaked(directory) {
	for (const entry of fs.readdirSync(directory, { recursive: true })) {
		if (entry.endsWith('.webgpu.cache')) {
			baked.set(entry.split(path.sep).slice(-3).join('/'), path.join(directory, entry));
		}
	}
}

// Layout: ShaderRD::save_shader_cache_bytes, maybe packed (shader_cache_pack_webgpu.h).
function bakedVariant(name) {
	const [file, index] = name.split('#');
	if (!baked.has(file)) {
		return null;
	}
	let bytes = fs.readFileSync(baked.get(file));
	if (bytes.toString('latin1', 0, 4) === 'GDSZ') {
		bytes = zstdDecompressSync(bytes.subarray(8));
	}
	let at = 12;
	for (let i = 0; i < Number(index); i++) {
		at += 4 + bytes.readUInt32LE(at);
	}
	return bytes.subarray(at + 4, at + 4 + bytes.readUInt32LE(at));
}

// Without the last flag Dawn rounds SwiftShader's texture limit down to 16,
// and a Forward+ export runs the Mobile renderer, whose shaders it lacks.
const FLAGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan',
	'--disable-dawn-features=tiered_adapter_limits'];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

const near = (a, b) => b !== undefined && a.split(',').every((value, i) => Math.abs(value - b.split(',')[i]) <= 6);

// Runs `steps` with a page that is up.
//   mode     how the page supplies shaders: off, none, or late
//   cells    the places to look at
//   respond  answers a request itself (true), or leaves it to the export's files
//   visitor  { profile, port } of a browser that comes back
async function play(name, directory, { mode = 'off', query = '', cells = CELLS, respond = () => false, visitor = {} }, steps) {
	const fetched = [];
	const server = http.createServer((request, response) => {
		response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
		response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
		// What a second visit does not fetch is then in the page's own storage.
		response.setHeader('Cache-Control', 'no-store');
		const url = new URL(request.url, 'http://x').pathname;
		fetched.push(path.basename(url));
		if (respond(path.basename(url), response)) {
			return;
		}
		if (url.startsWith('/baked/')) {
			const variant = bakedVariant(decodeURIComponent(url.slice(7)));
			response.writeHead(variant?.length ? 200 : 404).end(variant);
			return;
		}
		const file = path.join(directory, path.basename(url));
		if (fs.existsSync(file)) {
			response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
			fs.createReadStream(file).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise((resolve) => { server.listen(visitor.port ?? 0, '127.0.0.1', resolve); });
	visitor.port = server.address().port;
	const viewport = { width: 640, height: 360 };
	const browser = await chromium.launchPersistentContext(visitor.profile ?? '', { args: FLAGS, viewport });
	const log = [];
	try {
		const page = await browser.newPage();
		// Errors and what the engine warns of, without the lines that say where.
		page.on('console', (message) => {
			if (!/favicon|404/.test(message.text())) {
				log.push({ type: message.type(), text: message.text() });
			}
		});
		page.on('pageerror', (error) => log.push({ type: 'error', text: `PAGE ERROR ${error}` }));
		await page.addInitScript((supply) => {
			window.asked = [];
			// While window.heldPipelines is a promise, what compiles in the
			// background does not end before it.
			window.heldCompiles = 0;
			for (const method of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
				const create = GPUDevice.prototype[method];
				GPUDevice.prototype[method] = async function (...args) {
					const gate = window.heldPipelines;
					window.heldCompiles += gate ? 1 : 0;
					const pipeline = await create.apply(this, args);
					await gate;
					return pipeline;
				};
			}
			// The limit for loading the module is a minute. Its worker ends after
			// 30 idle seconds, which a slow machine can take between two frames
			// that need a shader; it would then fetch the module again.
			const TIMERS = { 60000: 5000, 30000: 600000 };
			const setTimer = window.setTimeout;
			window.setTimeout = (call, ms, ...rest) => setTimer(call, TIMERS[ms] ?? ms, ...rest);
			if (supply === 'off') {
				return;
			}
			const opened = new Promise((resolve) => { window.supplyShaders = resolve; });
			window.__godotWebGPUShaderFallback = async function (variant) {
				window.asked.push(variant);
				if (supply === 'none') {
					return null;
				}
				await opened;
				const response = await fetch(`/baked/${encodeURIComponent(variant)}`);
				return response.ok ? response.arrayBuffer() : null;
			};
		}, mode);
		await page.goto(`http://127.0.0.1:${visitor.port}/index.html${query}`);

		// The colours of the cells and the whole picture, once it is steady.
		// TAA never stops moving the edges: there only the cells have to be.
		// `until` says whether it is the one to wait for.
		const look = async (stage, { wholePicture = true, until = () => true } = {}) => {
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
					const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
					context.drawImage(bitmap, 0, 0);
					return at.map(({ x, y }) => Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3)).join());
				}, { data: shot.toString('base64'), at: [...cells, BACKGROUND] });
				// All one colour: still the loading screen.
				const steady = wholePicture ? last && shot.equals(last) : now.every((point, i) => near(point, points[i]));
				same = steady && new Set(now).size > 1 && until(shot) ? same + 1 : 0;
				last = shot;
				points = now;
			}
			check(`${name}: ${stage}: the picture is steady`, same >= 4, log.slice(-10));
			check(`${name}: ${stage}: the renderer is ${renderer}`, !forwardPlus || !log.some((line) => line.text.includes('fallback to the Mobile renderer')), log.slice(0, 10));
			const colors = [...points];
			return { shot: last, background: colors.pop(), colors };
		};
		return await steps({ page, look, log, fetched, asked: () => page.evaluate(() => window.asked) });
	} finally {
		fs.writeFileSync(path.join(output, `${name}-console.log`), log.map((line) => `${line.type}: ${line.text}`).join('\n'));
		await browser.close();
		server.closeAllConnections();
		await new Promise((resolve) => { server.close(resolve); });
	}
}

const complaints = (log) => log.filter((line) => line.type === 'error' || /WARNING|ERROR/.test(line.text)).map((line) => line.text);
const missing = (log) => log.filter((line) => line.text.includes('missing from the baked shader cache'));

fs.rmSync(project, { recursive: true, force: true });
fs.cpSync(path.join(import.meta.dirname, 'shader_fallback_fixture'), project, { recursive: true });
const settings = path.join(project, 'project.godot');
fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('RENDERER', renderer));
const templatePath = path.resolve(template).replaceAll('\\', '/');
const writePreset = (compileMissing) => fs.writeFileSync(path.join(project, 'export_presets.cfg'), `[preset.0]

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
${compileMissing ? '; Compiling the missing shaders is the default.' : 'shader_baker/missing_shaders=0'}
html/canvas_resize_policy=2
`);

// No fallback. The page's list of misses is what the second export bakes.
const incomplete = exportProject('incomplete');
const off = await play('off', incomplete, {}, async ({ page, look, log, asked }) => {
	const seen = await look('final');
	check('off: the page is not asked', (await asked()).length === 0);
	// Or "nothing" while a shader waits would not tell its absence from this.
	check('off: a default material stands in and can be seen', [0, 1, 2, 3].every((i) => seen.colors[i] !== seen.background), [seen.colors, seen.background]);
	check('off: every missing shader is an error', missing(log).length > 0 && missing(log).every((line) => line.type === 'error'), complaints(log));
	const listed = await page.evaluate(() => window.__godotWebGPUMissedShaders);
	fs.writeFileSync(path.join(project, 'webgpu_shaders.missed'), JSON.stringify({ version: 1, shaders: listed }));
	return { ...seen, listed, missing: missing(log).length };
});

const complete = exportProject('complete');
// Out of the project: a later export would ship what it finds there.
const bakedDirectory = path.join(output, 'baked');
fs.rmSync(bakedDirectory, { recursive: true, force: true });
fs.renameSync(path.join(project, '.godot', 'exported'), bakedDirectory);
collectBaked(bakedDirectory);
const reference = await play('reference', complete, {}, async ({ look, log }) => {
	const seen = await look('final');
	check('reference: nothing is missed', missing(log).length === 0, missing(log));
	check('reference: every cell is drawn', seen.colors.every((color) => color !== seen.background), [seen.colors, seen.background]);
	return { ...seen, complaints: complaints(log) };
});
const unexpected = (log) => complaints(log).filter((text) => !reference.complaints.includes(text));
CELLS.forEach((cell, i) => {
	check(`reference: ${cell.name} looks different from what stands in for it`, reference.colors[i] !== off.colors[i], reference.colors[i]);
});

const suppliedLate = (name, directory) => play(name, directory, { mode: 'late', query: '?lowpower' }, async ({ page, look, log, asked }) => {
	const before = await look('waiting');
	const pending = () => page.evaluate(() => window.__godotWebGPUCompilesPending);
	const waiting = await pending();
	check(`${name}: a game can see that shaders are on their way`, waiting > 0, waiting);
	CELLS.forEach((cell, i) => {
		const passed = cell.waits === 'other' ? before.colors[i] !== reference.colors[i] : before.colors[i] === (cell.waits === 'grey' ? off.colors[4] : before.background);
		check(`${name}: ${cell.name}: ${cell.waits} while it waits`, passed, [before.colors[i], before.background]);
	});
	check(`${name}: no complaint while they wait`, unexpected(log).length === 0, unexpected(log));
	const requests = await asked();
	check(`${name}: each variant is asked for once`, requests.length > 0 && new Set(requests).size === requests.length, requests);
	check(`${name}: only shaders of the scene are asked for`, requests.every((variant) => bakedVariant(variant)?.length), requests.filter((variant) => !bakedVariant(variant)?.length));
	await page.evaluate(() => window.supplyShaders());
	const after = await look('supplied');
	CELLS.forEach((cell, i) => {
		check(`${name}: ${cell.name}: drawn once it is supplied`, after.colors[i] === reference.colors[i], [after.colors[i], reference.colors[i]]);
	});
	check(`${name}: the picture is the one of a complete export`, after.shot !== null && after.shot.equals(reference.shot));
	check(`${name}: no complaint afterwards`, unexpected(log).length === 0, unexpected(log));
	check(`${name}: a game can see that nothing is on its way any more`, await page.waitForFunction(() => window.__godotWebGPUCompilesPending === 0, null, { timeout: 60000 }).then(() => true, () => false), await pending());
	// Drawing can take further variants, once the first is there.
	const all = await asked();
	check(`${name}: nothing is asked for again`, new Set(all).size === all.length, all);
	check(`${name}: fewer than ten variants of each scene shader`, all.filter((variant) => variant.startsWith('SceneForward')).length < 10 * new Set(all.filter((variant) => variant.startsWith('SceneForward')).map((variant) => variant.split('#')[0].split('/')[2])).size, all);
});
scenarios.push(() => suppliedLate('late', incomplete));

const shadowReference = await play('shadow-reference', complete, { query: SHADOW_QUERY, cells: SHADOW_CELLS }, async ({ look, log }) => {
	const seen = await look('final');
	check('shadow-reference: nothing is missed', missing(log).length === 0, missing(log));
	check('shadow-reference: the object and its shadow can be seen', new Set([...seen.colors, seen.background]).size === 3, [seen.colors, seen.background]);
	return seen;
});
const shadowLate = (name, directory) => play(name, directory, { mode: 'late', query: SHADOW_QUERY, cells: SHADOW_CELLS }, async ({ page, look, log, asked }) => {
	// The picture is all wall, so steady is all there is to see.
	await page.waitForFunction(() => window.asked.length > 0, null, { timeout: 120000 });
	await page.waitForTimeout(3000);
	check(`${name}: no complaint while they wait`, unexpected(log).length === 0, unexpected(log));
	await page.evaluate(() => window.supplyShaders());
	const seen = await look('supplied', { until: (shot) => shot.equals(shadowReference.shot) });
	check(`${name}: the picture is the one of a complete export`, seen.shot?.equals(shadowReference.shot), seen.colors);
	check(`${name}: no complaint afterwards`, unexpected(log).length === 0, unexpected(log));
	const requests = await asked();
	check(`${name}: two variants are asked for, once`, requests.length === 2 && new Set(requests).size === 2, requests);
});
scenarios.push(() => shadowLate('shadow', incomplete));

const swap = (name, directory) => play(name, directory, { mode: 'late', query: '?swap', cells: SWAP_CELLS }, async ({ page, look, log, asked }) => {
	const before = await look('before');
	const [node, instance, mirror, square] = before.colors;
	check(`${name}: the baked sky lights the mirror`, near(node, before.background) && near(instance, before.background) && mirror !== '0,0,0' && square !== before.background, [before.colors, before.background]);

	await page.evaluate(() => {
		window.heldPipelines = new Promise((resolve) => { window.releasePipelines = resolve; });
		window.swapNow = true;
	});
	await page.waitForFunction(() => window.asked.length > 0 && window.heldCompiles > 0, null, { timeout: 120000 });
	const sameAsBefore = (seen) => near(seen.background, before.background) && seen.colors.every((color, i) => near(color, before.colors[i]));
	const waiting = await look('waiting');
	check(`${name}: the old sky and its light stay, and no instance is drawn at the node`, sameAsBefore(waiting), [waiting.colors, waiting.background, before.colors, before.background]);

	// The shader is there, but its pipelines compile synchronously.
	await page.evaluate(() => window.supplyShaders());
	const held = await look('held');
	check(`${name}: the new sky waits for the background compiles`, sameAsBefore(held), [held.colors, held.background]);

	await page.evaluate(() => {
		window.heldPipelines = undefined;
		window.releasePipelines();
	});
	const after = await look('after', { until: (shot) => !shot.equals(held.shot) });
	check(`${name}: the new sky is drawn, and lights the mirror`, near(after.background, reference.background) && !near(after.colors[2], mirror), [after.colors, after.background, reference.background]);
	check(`${name}: the instance is where it belongs`, near(after.colors[0], after.background) && near(after.colors[1], square), [after.colors, after.background]);
	check(`${name}: nothing compiled next to the background compiles`, !log.some((line) => line.text.includes('compiled synchronously while')), complaints(log));
	check(`${name}: no complaint`, unexpected(log).length === 0, unexpected(log));
	const requests = await asked();
	check(`${name}: nothing is asked for again`, new Set(requests).size === requests.length, requests);
});
scenarios.push(() => swap('swap', incomplete));

// The same pack with the release engine.
function withReleaseEngine(directory) {
	const release = `${directory}-release`;
	fs.rmSync(release, { recursive: true, force: true });
	fs.cpSync(directory, release, { recursive: true });
	for (const extension of ['js', 'wasm']) {
		const file = spawnSync('unzip', ['-p', path.resolve(releaseTemplate), `godot.${extension}`], { maxBuffer: 1 << 28 });
		check(`release: godot.${extension} is in the template`, file.status === 0 && file.stdout.length > 0, String(file.stderr));
		fs.writeFileSync(path.join(release, `index.${extension}`), file.stdout);
	}
	return release;
}
if (releaseTemplate) {
	const release = withReleaseEngine(incomplete);
	scenarios.push(() => suppliedLate('late-release', release));
	scenarios.push(() => swap('swap-release', release));
}

scenarios.push(() => play('none', incomplete, { mode: 'none' }, async ({ look, log, asked }) => {
	const seen = await look('final');
	check('none: the picture is the one without a fallback', seen.colors.join() === off.colors.join(), [seen.colors, off.colors]);
	check('none: the errors are the ones without a fallback', missing(log).length === off.missing && missing(log).every((line) => line.type === 'error'), missing(log));
	const requests = await asked();
	check('none: each variant is asked for once', requests.length > 0 && new Set(requests).size === requests.length, requests);
}));

if (forwardPlus) {
	scenarios.push(() => play('taa', incomplete, { mode: 'late', query: '?taa' }, async ({ page, look, log, asked }) => {
		await page.waitForFunction(() => window.asked.length > 0, null, { timeout: 120000 });
		await page.evaluate(() => window.supplyShaders());
		const seen = await look('final', { wholePicture: false });
		CELLS.forEach((cell, i) => {
			check(`taa: ${cell.name} is drawn`, near(seen.colors[i], reference.colors[i]), [seen.colors[i], reference.colors[i]]);
		});
		check('taa: a further group was asked for', new Set((await asked()).filter((variant) => variant.startsWith('SceneForwardClusteredShaderRD')).map((variant) => variant.split('/')[1])).size > 1, await asked());
		check('taa: no complaint', unexpected(log).length === 0, unexpected(log));
	}));
}

// The module. Its files are the only ones an export with it has besides.
fs.rmSync(path.join(project, 'webgpu_shaders.missed'));
fs.rmSync(path.join(project, '.godot', 'exported'), { recursive: true, force: true });
const compiling = exportProject('compiling', true);
const moduleFiles = (fetched) => fetched.filter((file) => file.includes('shader_module'));
const compiled = async (name, directory) => {
	const visitor = { profile: fs.mkdtempSync(path.join(os.tmpdir(), 'shader-fallback-profile-')) };
	for (const visit of [name, `${name}-stored`]) {
		await play(visit, directory, { query: '?lowpower', visitor }, async ({ look, log, fetched }) => {
			const seen = await look('final', { until: (shot) => shot.equals(reference.shot) });
			check(`${visit}: the picture is the one of a complete export`, seen.shot?.equals(reference.shot), [seen.colors, reference.colors]);
			check(`${visit}: no complaint`, unexpected(log).length === 0, unexpected(log));
			check(`${visit}: the module is ${visit === name ? 'fetched once' : 'not fetched'}`, moduleFiles(fetched).length === (visit === name ? 2 : 0), moduleFiles(fetched));
		});
	}
	fs.rmSync(visitor.profile, { recursive: true, force: true });
	await play(`${name}-shadow`, directory, { query: SHADOW_QUERY, cells: SHADOW_CELLS }, async ({ look, log }) => {
		const seen = await look('final', { until: (shot) => shot.equals(shadowReference.shot) });
		check(`${name}-shadow: the picture is the one of a complete export`, seen.shot?.equals(shadowReference.shot), seen.colors);
		check(`${name}-shadow: no complaint`, unexpected(log).length === 0, unexpected(log));
	});
};
scenarios.push(() => compiled('compiled', compiling));
if (releaseTemplate) {
	const release = withReleaseEngine(compiling);
	scenarios.push(() => compiled('compiled-release', release));
}

const FAILURES = {
	absent: (file, response) => file.includes('shader_module') && response.writeHead(404).end(),
	broken: (file, response) => file.endsWith('shader_module.wasm') && response.end(Buffer.alloc(1000, 7)),
	stuck: (file) => file.endsWith('shader_module.wasm'),
	crashing: (file, response) => {
		if (file.endsWith('shader_module.js')) {
			response.setHeader('Content-Type', 'text/javascript');
			response.end("onmessage = ({ data }) => { if (data.type === 'load') { postMessage({}); } else { throw new Error('crashed'); } };");
			return true;
		}
		return false;
	},
};
for (const [name, respond] of Object.entries(FAILURES)) {
	scenarios.push(() => play(name, compiling, { respond }, async ({ look, log, fetched }) => {
		const seen = await look('final', { until: () => missing(log).length >= off.missing });
		check(`${name}: the picture is the one without a fallback`, seen.colors.join() === off.colors.join(), [seen.colors, off.colors]);
		check(`${name}: the errors are the ones without a fallback`, missing(log).length === off.missing && missing(log).every((line) => line.type === 'error'), missing(log));
		const reasons = log.filter((line) => /lacks cannot be compiled|no shader for/.test(line.text));
		check(`${name}: the reason is an error`, reasons.length > 0 && (name === 'crashing' || reasons.length === 1), reasons);
		check(`${name}: a module that does not load is not tried again`, name === 'crashing' || moduleFiles(fetched).length <= 3, moduleFiles(fetched));
	}));
}

fs.writeFileSync(path.join(project, 'webgpu_shaders.missed'), JSON.stringify({ version: 1, shaders: off.listed }));
const nothingMissing = exportProject('compiling-complete', true);
scenarios.push(() => play('unneeded', nothingMissing, {}, async ({ look, fetched }) => {
	const seen = await look('final');
	check('unneeded: the picture is the reference', seen.shot?.equals(reference.shot));
	check('unneeded: the module is not fetched', moduleFiles(fetched).length === 0, moduleFiles(fetched));
}));
await runScenarios(Number(process.env.JOBS ?? 2));

console.log(failed ? `shader fallback: ${failed} check(s) FAILED, see ${output}` : 'shader fallback: OK');
process.exit(failed ? 1 : 0);
