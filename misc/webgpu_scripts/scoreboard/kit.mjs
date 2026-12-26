// What work.mjs and time.mjs share: the exports, PlayCanvas, and the server.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const PLAYCANVAS = '2.25.0';
const PLAYCANVAS_INTEGRITY = 'sha512-NTZk9uXrWul3pWalhOMMtjHAAFYiRh87Wu0pDnHJa6Q0K6RfhFD4ApZZ6IahXbqVRot2tijA3kEr0MfYmulfZg==';
export const METHODS = ['mobile', 'forward_plus'];
export const ENGINES = [...METHODS, 'playcanvas'];
export const sceneName = (s) => `${s.n}-${s.unique ? 'unique' : 'shared'}-${s.moving ? 'moving' : 'still'}`;

export function run(command, args, settings) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...settings });
		let log = '';
		child.stdout.on('data', (data) => { log += data; });
		child.stderr.on('data', (data) => { log += data; });
		child.on('error', reject);
		child.on('close', (code) => (code === 0 ? resolve(log) : reject(new Error(`${command} ${args.join(' ')} failed (${code}): ${log.slice(-3000)}`))));
	});
}

export async function fetchPlayCanvas(output) {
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

export async function exportPack(editor, method, output) {
	const project = path.join(output, `project-${method}`);
	fs.rmSync(project, { recursive: true, force: true });
	fs.cpSync(path.join(here, 'godot'), project, { recursive: true, filter: (file) => path.basename(file) !== '.godot' });
	const settings = path.join(project, 'project.godot');
	fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('"mobile"', `"${method}"`));
	const pack = path.join(output, `${method}.pck`);
	fs.rmSync(pack, { force: true });
	await run(editor, ['--headless', '--path', project, '--import']);
	const log = await run(editor, ['--path', project, '--export-pack', 'Web', pack,
		'--rendering-method', method, '--rendering-driver', 'vulkan', '--verbose']);
	fs.writeFileSync(path.join(output, `${method}-export.log`), log);
	if (!fs.existsSync(pack)) {
		throw new Error(`The ${method} export made no pack: ${log.slice(-3000)}`);
	}
}

export async function unpackTemplate(file, output) {
	const directory = path.join(output, 'template');
	fs.rmSync(directory, { recursive: true, force: true });
	fs.mkdirSync(directory);
	await (process.platform === 'win32' ? run('tar', ['-xf', file, '-C', directory]) : run('unzip', ['-q', file, '-d', directory]));
	return directory;
}

const godotPage = (name, method, { template, packs }) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scoreboard: Godot</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000 } canvas { display: block; outline: none }</style>
<script src="/scoreboard.js"></script>
</head>
<body>
<canvas id="canvas"></canvas>
<script src="/builds/${name}/godot.js"></script>
<script>
new Engine({ canvasResizePolicy: 2, experimentalWebGPU: true, fileSizes: ${JSON.stringify({ [`/builds/${name}/godot.wasm`]: fs.statSync(path.join(template, 'godot.wasm')).size, [`/builds/${name}/${method}.pck`]: fs.statSync(path.join(packs, `${method}.pck`)).size })} })
	.startGame({ executable: '/builds/${name}/godot', mainPack: '/builds/${name}/${method}.pck', onExit: (code) => scoreboard.errors.push('The engine quit with ' + code) })
	.catch((e) => scoreboard.errors.push('startGame failed: ' + e));
</script>
</body>
</html>`;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };

// builds: { name: { template, packs } }, two directories each.
// instrument: the script that provides window.scoreboard, probe.js or timer.js.
// answer(request, response, pathname) takes what is not a file; true if it did.
export async function serve({ builds, playcanvas, instrument, answer = () => false, cache = 'no-store' }) {
	const files = {
		'/scoreboard.js': path.join(here, instrument),
		'/scene.json': path.join(here, 'godot', 'scene.json'),
		'/playcanvas/index.html': path.join(here, 'playcanvas', 'index.html'),
		'/playcanvas/scene.js': path.join(here, 'playcanvas', 'scene.js'),
		'/playcanvas/playcanvas.mjs': playcanvas,
	};
	for (const [name, { template, packs }] of Object.entries(builds)) {
		for (const file of fs.readdirSync(template)) {
			files[`/builds/${name}/${file}`] = path.join(template, file);
		}
		for (const method of METHODS) {
			files[`/builds/${name}/${method}.pck`] = path.join(packs, `${method}.pck`);
		}
	}
	const server = http.createServer((request, response) => {
		const { pathname } = new URL(request.url, 'http://x');
		const [, build, method] = pathname.match(/^\/godot\/([\w-]+)\/(\w+)\.html$/) ?? [];
		response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
		response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
		// A page that is stored could come back with its GPU device still alive.
		response.setHeader('Cache-Control', files[pathname] && !pathname.endsWith('.html') ? cache : 'no-store');
		if (Object.hasOwn(builds, build ?? '') && METHODS.includes(method)) {
			response.writeHead(200, { 'Content-Type': 'text/html' }).end(godotPage(build, method, builds[build]));
		} else if (Object.hasOwn(files, pathname)) {
			response.writeHead(200, { 'Content-Type': TYPES[path.extname(pathname)] ?? 'application/octet-stream' });
			fs.createReadStream(files[pathname]).pipe(response);
		} else if (!answer(request, response, pathname)) {
			response.writeHead(pathname === '/favicon.ico' ? 204 : 404).end();
		}
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { server, port: server.address().port };
}

export const addressOf = (engine, build = 'current') => (engine === 'playcanvas' ? '/playcanvas/index.html' : `/godot/${build}/${engine}.html`);
