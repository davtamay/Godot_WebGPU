// Shaders that the export did not bake, compiled while the game runs (see
// docs/webgpu-shader-fallback.md), on Mobile and on Forward+:
//
//   off        The export has no compiler: today's error, no request.
//   baked      Every shader is baked: the reference picture, and no request for
//              the compiler although the export has one.
//   automatic  Nothing is baked. While the compiler is held back the objects are
//              absent and the console is clean; then the picture is the baked
//              one. A second visit takes the shaders from the browser's cache.
//   failures   The compiler is missing, is a wrong file, or crashes: the errors
//              and the picture of "off".
//   preload    The compiler is fetched without a miss, once the game runs.
//   release    As "automatic" with the release template.
//
// Usage: node shader-fallback-smoke.mjs <editor> <debug_template.zip> <release_template.zip> [output_dir]
// The templates need the shader module (shader_module/package.py). The editor
// needs Tint (GODOT_TINT_PATH, or tint beside it) and a display with Vulkan (on
// Linux without a screen: xvfb-run -a node ...). Run from a directory whose
// node_modules provides `playwright`. THREADS=1 is for threaded templates.
// RENDERERS=mobile or forward_plus runs one of the two.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const [editor, debugTemplate, releaseTemplate, outputArgument] = process.argv.slice(2);
if (!releaseTemplate) {
	console.error('usage: node shader-fallback-smoke.mjs <editor> <debug_template.zip> <release_template.zip> [output_dir]');
	process.exit(2);
}
const output = path.resolve(outputArgument ?? fs.mkdtempSync(path.join(os.tmpdir(), 'shader-fallback-')));
const threads = process.env.THREADS === '1';
const renderers = process.env.RENDERERS?.split(',') ?? ['mobile', 'forward_plus'];
const MODES = { off: 0, automatic: 1, preload: 2 };
const LOADING_SCREEN = 'godot-webgpu-preparing'; // GodotWebGPUHold.ID
const MISSED = 'missing from the baked shader cache';

let failed = 0;
function check(name, passed, detail) {
	console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 1500)}`}`);
	failed += !passed;
}

const slashes = (file) => path.resolve(file).replaceAll('\\', '/');

// Every export has a project folder of its own, because a project keeps the
// shaders it baked before.
async function exportProject(renderer, name, { mode, list = null, release = false }) {
	const project = path.join(output, `${renderer}-${name}-project`);
	const directory = path.join(output, `${renderer}-${name}`);
	fs.rmSync(project, { recursive: true, force: true });
	fs.rmSync(directory, { recursive: true, force: true });
	fs.cpSync(path.join(import.meta.dirname, 'shader_fallback_fixture'), project, { recursive: true });
	fs.mkdirSync(directory, { recursive: true });
	const settings = path.join(project, 'project.godot');
	fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('"mobile"', `"${renderer}"`));
	if (list) {
		fs.writeFileSync(path.join(project, 'webgpu_shaders.missed'), list);
	}
	fs.writeFileSync(path.join(project, 'export_presets.cfg'), `[preset.0]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""

[preset.0.options]

custom_template/debug="${slashes(debugTemplate)}"
custom_template/release="${slashes(releaseTemplate)}"
variant/extensions_support=false
variant/thread_support=${threads}
vram_texture_compression/for_desktop=false
vram_texture_compression/for_mobile=false
shader_baker/enabled=true
shader_baker/missed_shaders=${MODES[mode]}
html/canvas_resize_policy=2
`);
	const child = spawn(path.resolve(editor), ['--path', project, '--rendering-method', renderer, '--audio-driver', 'Dummy',
		release ? '--export-release' : '--export-debug', 'Web', path.join(directory, 'index.html')]);
	let log = '';
	const read = (data) => {
		if (log.length < 1 << 25) {
			log += data;
		}
	};
	child.stdout.on('data', read);
	child.stderr.on('data', read);
	// An export takes a minute or two; one that hangs must not stop the gate.
	const timer = setTimeout(() => child.kill('SIGKILL'), 600000);
	const status = await new Promise((resolve) => { child.on('close', resolve); });
	clearTimeout(timer);
	fs.writeFileSync(path.join(output, `${renderer}-${name}-export.log`), log);
	check(`${renderer} ${name}: exported`, status === 0 && fs.existsSync(path.join(directory, 'index.pck')), log.slice(-800));
	return directory;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

// One browser and web server for the plays of one renderer.
class Player {
	constructor(renderer) {
		this.renderer = renderer;
	}

	async start() {
		this.browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan',
			// Without it SwiftShader has fewer sampled textures than Forward+ needs.
			'--disable-dawn-features=tiered_adapter_limits'] });
		this.compare = await this.browser.newPage();
	}

	async stop() {
		await this.browser.close();
	}

	// Pixels that differ by more than one step in a channel.
	async difference(a, b) {
		return this.compare.evaluate(async (pictures) => {
			const [x, y] = await Promise.all(pictures.map(async (data) => {
				const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
				context.drawImage(bitmap, 0, 0);
				return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
			}));
			let count = 0;
			for (let i = 0; i < x.length; i += 4) {
				count += [0, 1, 2].some((channel) => Math.abs(x[i + channel] - y[i + channel]) > 1);
			}
			return count;
		}, [a.toString('base64'), b.toString('base64')]);
	}

	// `serve` can answer a request for one of the module's files itself. With
	// ?nowarm no pipelines compile in the background; SwiftShader needs more
	// than a minute for those, behind the loading screen.
	async open(name, directory, { query = '?nowarm', serve = () => false, profile = null } = {}) {
		const requests = [];
		const server = http.createServer(async (request, response) => {
			response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
			response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
			const file = path.basename(new URL(request.url, 'http://x').pathname) || 'index.html';
			if (file.includes('.shaders.')) {
				requests.push(file);
				if (await serve(file, response, requests)) {
					return;
				}
			}
			if (fs.existsSync(path.join(directory, file))) {
				response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
				fs.createReadStream(path.join(directory, file)).pipe(response);
			} else {
				response.writeHead(404).end();
			}
		});
		await new Promise((resolve) => { server.listen(profile?.port ?? 0, '127.0.0.1', resolve); });
		const { port } = server.address();
		const context = profile?.context ?? await this.browser.newContext({ viewport: { width: 640, height: 360 }, acceptDownloads: true });
		const page = await context.newPage();
		// Desktops accept shaders that phones reject: report a phone's limit,
		// which the loader then asks of the device, so the browser enforces it.
		await page.addInitScript(() => {
			Object.defineProperty(window.GPUSupportedLimits.prototype, 'maxInterStageShaderVariables', { get: () => 16 });
		});
		const log = [];
		page.on('console', (message) => log.push(`${message.type()}: ${message.text()}`));
		page.on('pageerror', (error) => log.push(`error: page error ${error}`));
		await page.goto(`http://127.0.0.1:${port}/index.html${query}`);
		const run = {
			page, log, requests,
			picture: null,
			// Messages that say that something is wrong. The browser's own
			// report of a failed request is left out: a missing file is a test.
			problems: () => log.filter((line) => /^(error|warning)|ERROR|WARNING/.test(line) && !/Failed to load resource/.test(line)),
			missed: () => log.filter((line) => line.includes(MISSED)).map((line) => line.replace(/^\w+: /, '')),
			// Until the picture stands still and `done` agrees. The limit is
			// generous: Forward+ on a busy machine draws about one frame a second.
			settle: async (done = () => true, seconds = 300) => {
				let same = 0;
				for (const limit = Date.now() + seconds * 1000; Date.now() < limit;) {
					await page.waitForTimeout(700);
					const shot = await page.screenshot({ timeout: 60000 }).catch(() => null);
					const loading = await page.evaluate((id) => document.getElementById(id) !== null, LOADING_SCREEN).catch(() => true);
					if (!shot || loading || !log.some((line) => line.includes('FIXTURE READY'))) {
						continue;
					}
					same = run.picture && shot.equals(run.picture) ? same + 1 : 0;
					run.picture = shot;
					if (same >= 3 && await done(shot)) {
						fs.writeFileSync(path.join(output, `${this.renderer}-${name}.png`), shot);
						return true;
					}
				}
				if (run.picture) {
					fs.writeFileSync(path.join(output, `${this.renderer}-${name}.png`), run.picture);
				}
				return false;
			},
			close: async (keep = false) => {
				fs.writeFileSync(path.join(output, `${this.renderer}-${name}-console.log`), log.join('\n'));
				await (keep ? page.close() : context.close());
				await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
				return { context, port };
			},
		};
		return run;
	}
}

async function testRenderer(renderer) {
	const player = new Player(renderer);
	const is = (name, passed, detail) => check(`${renderer} ${name}`, passed, detail);
	const [offDirectory, automaticDirectory] = await Promise.all([
		exportProject(renderer, 'off', { mode: 'off' }),
		exportProject(renderer, 'automatic', { mode: 'automatic' }),
	]);
	await player.start();
	try {
		// Off: what has to stay as it is.
		const off = await player.open('off', offDirectory);
		is('off: the picture settles', await off.settle(), off.log.slice(-10));
		is('off: the misses are reported', off.missed().length >= 8, off.missed());
		is('off: no request for the module', off.requests.length === 0, off.requests);
		is('off: the export has no module', !fs.readdirSync(offDirectory).some((file) => file.includes('.shaders.')), fs.readdirSync(offDirectory));
		const [download] = await Promise.all([off.page.waitForEvent('download'), off.page.evaluate(() => window.__godotWebGPUSaveMissedShaders())]);
		const list = fs.readFileSync(await download.path(), 'utf8');
		await off.close();

		const [bakedDirectory, releaseDirectory] = await Promise.all([
			exportProject(renderer, 'baked', { mode: 'automatic', list }),
			exportProject(renderer, 'release', { mode: 'automatic', release: true }),
		]);

		// What the device itself reports, whatever the materials.
		const absent = await player.open('absent', bakedDirectory, { query: '?nowarm&absent' });
		is('absent: the picture settles', await absent.settle(), absent.log.slice(-10));
		const usual = new Set(absent.problems());
		is('absent: no miss is reported', absent.missed().length === 0, absent.missed());
		await absent.close();
		const unusual = (run) => run.problems().filter((line) => !usual.has(line));

		// Baked: the reference, and nothing extra without a miss.
		const baked = await player.open('baked', bakedDirectory);
		is('baked: the picture settles', await baked.settle(), baked.log.slice(-10));
		is('baked: no request for the module', baked.requests.length === 0, baked.requests);
		is('baked: the console is clean', unusual(baked).length === 0, unusual(baked));
		is('baked: differs from "off"', await player.difference(baked.picture, off.picture) > 1000);
		await baked.close();
		is('absent: differs from "baked"', await player.difference(baked.picture, absent.picture) > 1000);

		// Automatic: first held back, then delivered.
		const equals = (picture) => async (shot) => await player.difference(shot, picture) === 0;
		let release = null;
		const held = new Promise((resolve) => { release = resolve; });
		const automatic = await player.open('automatic', automaticDirectory, { serve: () => held });
		is('pending: the objects are absent', await automatic.settle(equals(absent.picture)), automatic.picture && await player.difference(automatic.picture, absent.picture));
		if (automatic.picture) {
			fs.writeFileSync(path.join(output, `${renderer}-pending.png`), automatic.picture);
		}
		is('pending: the console is clean', unusual(automatic).length === 0, unusual(automatic));
		const started = Date.now();
		release(false);
		is('automatic: the picture is the baked one', await automatic.settle(equals(baked.picture)), automatic.picture && await player.difference(automatic.picture, baked.picture));
		console.log(`      ${renderer} automatic: ${((Date.now() - started) / 1000).toFixed(1)} s until the picture stood still`);
		is('automatic: the console is clean', unusual(automatic).length === 0, unusual(automatic));
		is('automatic: each file was requested once', automatic.requests.toSorted().join() === 'index.shaders.js,index.shaders.wasm', automatic.requests);
		const profile = await automatic.close(true);
		const again = await player.open('second-visit', automaticDirectory, { profile });
		is('second visit: the picture is the baked one', await again.settle(equals(baked.picture)), again.picture && await player.difference(again.picture, baked.picture));
		is('second visit: no request for the module', again.requests.length === 0, again.requests);
		is('second visit: the console is clean', unusual(again).length === 0, unusual(again));
		await again.close();

		// Whatever is wrong with the module, the game is as without it.
		const answer = (status, type, body) => (response) => {
			response.setHeader('Content-Type', type);
			response.writeHead(status).end(body);
			return true;
		};
		// Shaders that the fixture drops at once are left out: a compile that
		// fails after that has nothing to report any more.
		const lasting = (run) => run.missed().filter((line) => !line.includes('diffuse_lambert')).toSorted();
		is('off: the fixture drops two shaders', off.missed().length - lasting(off).length === 2, off.missed());
		const failures = {
			'missing module': (file, response) => file.endsWith('.wasm') && answer(404, 'text/plain', '')(response),
			'missing worker': (file, response) => file.endsWith('.js') && answer(404, 'text/plain', '')(response),
			'wrong module': (file, response) => file.endsWith('.wasm') && answer(200, 'application/wasm', Buffer.from('0061736d01000000', 'hex'))(response),
			'crashing module': (file, response) => file.endsWith('.js') && answer(200, 'text/javascript',
				`${fs.readFileSync(path.join(automaticDirectory, 'index.shaders.js'), 'utf8')}\nconst instantiateIntact = instantiate;\ninstantiate = async () => { await instantiateIntact(); instance._shader_module_compile = () => { throw new WebAssembly.RuntimeError('unreachable'); }; };\n`)(response),
			'dying worker': (file, response) => file.endsWith('.js') && answer(200, 'text/javascript',
				"self.onmessage = (event) => { if (event.data.type === 'load') { self.postMessage({ type: 'ready' }); } else { throw new Error('gone'); } };")(response),
		};
		for (const [name, serve] of Object.entries(failures)) {
			const run = await player.open(name.replace(' ', '-'), automaticDirectory, { serve });
			const settled = await run.settle(async (shot) => lasting(run).length >= lasting(off).length && equals(off.picture)(shot));
			is(`${name}: the picture is the one of "off"`, settled, run.picture && await player.difference(run.picture, off.picture));
			is(`${name}: the errors are the ones of "off"`, lasting(run).join('\n') === lasting(off).join('\n'), run.missed());
			// Where an error was found can differ, but not what it is.
			const known = new Set(off.problems());
			const other = run.problems().filter((line) => !known.has(line) && !/^error: {3,}/.test(line));
			is(`${name}: no other problem`, other.length === 0, other);
			is(`${name}: it does not ask for ever`, run.requests.length <= 6, run.requests);
			await run.close();
		}

		// Preload, with what the exporter writes into the page for it.
		const preloadDirectory = path.join(output, `${renderer}-preload`);
		fs.rmSync(preloadDirectory, { recursive: true, force: true });
		fs.cpSync(bakedDirectory, preloadDirectory, { recursive: true });
		const html = fs.readFileSync(path.join(bakedDirectory, 'index.html'), 'utf8');
		is('preload: the page can ask for it', html.includes('"preload":false'));
		fs.writeFileSync(path.join(preloadDirectory, 'index.html'), html.replace('"preload":false', '"preload":true'));
		const preload = await player.open('preload', preloadDirectory);
		is('preload: the module is fetched, the worker is not started', await preload.settle(() => preload.requests.length > 0) && preload.requests.join() === 'index.shaders.wasm', preload.requests);
		await preload.close();

		// Without the shortcut of the other plays.
		const shipped = await player.open('release', releaseDirectory, { query: '' });
		is('release: the picture is the baked one', await shipped.settle(equals(baked.picture)), shipped.picture && await player.difference(shipped.picture, baked.picture));
		is('release: the console is clean', unusual(shipped).length === 0, unusual(shipped));
		await shipped.close();
	} finally {
		await player.stop();
	}
}

fs.mkdirSync(output, { recursive: true });
for (const result of await Promise.allSettled(renderers.map(testRenderer))) {
	check('ran to the end', result.status === 'fulfilled', String(result.reason?.stack));
}
console.log(failed ? `shader fallback: ${failed} check(s) FAILED, see ${output}` : 'shader fallback: OK');
process.exit(failed ? 1 : 0);
