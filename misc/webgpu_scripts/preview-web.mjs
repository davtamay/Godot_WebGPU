// Exports a project for the web, opens it in Chrome and reports what happened:
// whether it started, on which renderer, its errors, and a screenshot. One
// command for "does my change work in the browser", for people and for tools.
//
// Usage (from a directory whose package.json provides playwright):
//   node preview-web.mjs <project_dir> [options]
//     --editor <path>    Godot editor (default: $GODOT_EDITOR, else bin/ here)
//     --preset <name>    export preset (default: the project's first Web preset)
//     --method <name>    renderer to export with (default: the project's)
//     --out <dir>        where to export (default: a folder in the temp directory)
//     --query <a=1&b=2>  added to the page's address
//     --debug            export with the debug template. Only that one reports
//                        errors in running scripts (a call on null, a wrong
//                        index); release templates leave them out
//     --wait <seconds>   how long the game runs before the screenshot (default 3)
//     --size <WxH>       page size (default 1280x720)
//     --webgl            hide WebGPU from the page, to see the WebGL fallback
//     --phone            identify as an Android phone
//     --headless         no visible window
//     --no-export        check the last export again
//     --watch            stay open; export and reload whenever the project changes
//
// The project and its presets are not changed: compression is turned off for
// this export only. The last line printed is a JSON report; the exit code is 0
// when the game started without errors.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(path.join(process.cwd(), 'package.json'))('playwright');

const flags = new Set(['debug', 'webgl', 'phone', 'headless', 'no-export', 'watch']);
const opts = {};
let project = null;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	const name = arg.replace(/^--/, '');
	if (name === arg) {
		project = path.resolve(arg);
	} else {
		opts[name] = flags.has(name) ? true : process.argv[++i];
	}
}
function die(message) {
	console.error(`preview-web: ${message}`);
	process.exit(2);
}
if (!project || !fs.existsSync(path.join(project, 'project.godot'))) {
	die('name a project folder (one with a project.godot)');
}
const here = path.dirname(fileURLToPath(import.meta.url));
const editor = opts.editor ?? process.env.GODOT_EDITOR ?? ['godot.windows.editor.x86_64.console.exe', 'godot.linuxbsd.editor.x86_64', 'godot.macos.editor.universal']
	.map((file) => path.join(here, '..', '..', 'bin', file)).find((file) => fs.existsSync(file));
const out = path.resolve(opts.out ?? path.join(os.tmpdir(), `godot-web-preview-${crypto.createHash('sha1').update(project).digest('hex').slice(0, 10)}`));

function presetName() {
	if (opts.preset) {
		return opts.preset;
	}
	const file = path.join(project, 'export_presets.cfg');
	const sections = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/^\[/m) : [];
	const web = sections.find((s) => /^preset\.\d+\]/.test(s) && /^platform="Web"/m.test(s));
	return web?.match(/^name="(.*)"/m)?.[1] ?? die('the project has no Web export preset (Project > Export)');
}

async function exportProject() {
	if (!editor) {
		die('no editor found; pass --editor or set GODOT_EDITOR');
	}
	fs.mkdirSync(out, { recursive: true });
	const args = ['--path', project, '--rendering-driver', 'vulkan', '--audio-driver', 'Dummy'];
	if (opts.method) {
		args.push('--rendering-method', opts.method);
	}
	args.push(opts.debug ? '--export-debug' : '--export-release', presetName(), path.join(out, 'index.html'));
	const started = Date.now();
	const lines = [];
	// A stale page would hide a failed export.
	fs.rmSync(path.join(out, 'index.html'), { force: true });
	const code = await new Promise((resolve) => {
		const child = spawn(editor, args, { env: { ...process.env, GODOT_WEB_COMPRESSION_MODE: '0' } });
		let rest = '';
		const read = (data) => {
			const text = (rest + data).split(/\r?\n/);
			rest = text.pop();
			// eslint-disable-next-line no-control-regex
			lines.push(...text.map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim()));
		};
		child.stdout.on('data', read);
		child.stderr.on('data', read);
		child.on('error', () => resolve(-1));
		child.on('close', resolve);
	});
	const errors = lines.filter((line) => /^(SCRIPT ERROR|ERROR|USER ERROR|Parse Error)/.test(line));
	return { ok: code === 0 && fs.existsSync(path.join(out, 'index.html')), seconds: (Date.now() - started) / 1000, errors: [...new Set(errors)] };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
	const file = path.join(out, decodeURIComponent(new URL(req.url, 'http://x').pathname));
	if (!file.startsWith(out + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404).end();
		return;
	}
	res.writeHead(200, {
		'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
		'Content-Length': fs.statSync(file).size,
		'Cache-Control': 'no-store',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Embedder-Policy': 'require-corp',
	});
	fs.createReadStream(file).pipe(res);
});

let page = null;
async function openPage() {
	const [width, height] = (opts.size ?? '1280x720').split('x').map(Number);
	const browser = await chromium.launch({ channel: 'chrome', headless: !!opts.headless, args: ['--force_high_performance_gpu', '--autoplay-policy=no-user-gesture-required', ...(process.env.BOOT_ARGS ?? '').split(' ').filter(Boolean)] });
	const context = await browser.newContext({
		viewport: { width, height },
		...(opts.phone ? { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36', hasTouch: true } : {}),
	});
	page = await context.newPage();
	if (opts.webgl) {
		await page.addInitScript('delete Navigator.prototype.gpu;');
	}
	browser.on('disconnected', () => opts.watch && process.exit(0));
	return browser;
}

async function check() {
	const errors = [];
	const warnings = [];
	let renderer = null;
	let last = null;
	const onConsole = (message) => {
		const text = message.text().trim();
		renderer ??= text.match(/^(?:WebGPU \d|OpenGL API).*/)?.[0] ?? null;
		if (/favicon|Failed to load resource/.test(text)) {
			return;
		}
		if (/^at: /.test(text) && last) {
			// Where the message before it comes from.
			last.push(`${last.pop()} (${text})`);
			return;
		}
		if (/^(GDScript backtrace|\[\d+\] )/.test(text) && last) {
			last.push(`${last.pop()}\n${text}`);
			return;
		}
		if (/^(USER )?WARNING:|^Blocking on the main thread/.test(text) || message.type() === 'warning') {
			last = warnings;
		} else if (message.type() === 'error' || /^(SCRIPT |USER )?ERROR:/.test(text)) {
			last = errors;
		} else {
			return;
		}
		last.push(text.slice(0, 1000));
	};
	const onError = (error) => errors.push(`page: ${error.message}`);
	const onFailed = (response) => response.status() >= 400 && !/favicon/.test(response.url()) && errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
	page.on('console', onConsole);
	page.on('pageerror', onError);
	page.on('response', onFailed);
	await page.goto(`http://127.0.0.1:${server.address().port}/index.html?${opts.query ?? ''}`);
	// Shown: the page's own loading screen and the engine's are gone. The
	// first one stays, with a message, when the game cannot start.
	const state = await page.waitForFunction(() => {
		const notice = document.getElementById('status-notice');
		if (notice && notice.offsetParent !== null && notice.innerText.trim()) {
			return { failed: notice.innerText.trim() };
		}
		return !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing') ? { shown: Math.round(performance.now()) } : null;
	}, null, { timeout: 120000 }).then((handle) => handle.jsonValue(), () => ({ failed: 'The loading screen was still up after two minutes.' }));
	if (state.failed) {
		errors.push(state.failed);
	} else {
		await page.waitForTimeout(1000 * Number(opts.wait ?? 3));
	}
	const screenshot = path.join(out, 'preview.png');
	await page.screenshot({ path: screenshot });
	page.off('console', onConsole);
	page.off('pageerror', onError);
	page.off('response', onFailed);
	return { started: !state.failed, shown_seconds: state.shown ? state.shown / 1000 : null, renderer, errors: [...new Set(errors)].slice(0, 50), warnings: [...new Set(warnings)].slice(0, 20), screenshot };
}

async function run() {
	const exported = opts['no-export'] ? { ok: fs.existsSync(path.join(out, 'index.html')), seconds: 0, errors: [] } : await exportProject();
	const report = { ok: false, project, template: opts['no-export'] ? undefined : (opts.debug ? 'debug' : 'release'), export_seconds: exported.seconds, export_errors: exported.errors };
	if (exported.ok) {
		Object.assign(report, await check(), { url: `http://127.0.0.1:${server.address().port}/index.html` });
		report.ok = report.started && report.errors.length === 0;
	}
	console.log(JSON.stringify(report));
	return report;
}

function projectState() {
	const hash = crypto.createHash('sha1');
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.name.startsWith('.') || file === out) {
				continue;
			}
			if (entry.isDirectory()) {
				walk(file);
			} else if (!/\.(uid|import|log|tmp)$/.test(entry.name)) {
				const { mtimeMs, size } = fs.statSync(file);
				hash.update(`${file}:${mtimeMs}:${size};`);
			}
		}
	};
	walk(project);
	return hash.digest('hex');
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await openPage();
let state = projectState();
const report = await run();
if (!opts.watch) {
	await browser.close();
	server.close();
	process.exit(report.ok ? 0 : 1);
}
for (;;) {
	await new Promise((resolve) => setTimeout(resolve, 500));
	const now = projectState();
	if (now !== state) {
		// Let an editor finish saving several files.
		await new Promise((resolve) => setTimeout(resolve, 300));
		state = projectState();
		await run();
	}
}
