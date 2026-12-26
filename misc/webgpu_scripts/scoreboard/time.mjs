// Times the scoreboard scene in this engine and in PlayCanvas, on this computer
// and on a phone. See docs/webgpu-scoreboard.md.
//
// Usage: node time.mjs --editor <editor> [--against <editor>] [--on pc|phone|both]
//                      [--rounds <n>] [--only <text>] [--output <dir>]
//   --editor    an editor with its export templates: the unpacked Windows
//               package, or one with templates installed. Or a directory
//               build-<name> of an earlier run, which saves the export
//   --against   a second one, played in turn with the first: what did a change do
//   --template, --against-template   a single-threaded release template (.zip) to
//               use in place of the installed one
//   --only      the cases whose name contains the text
//   --browser   the Chrome to start on this computer
//   --serial    the phone, if adb knows more than one device
//   --adb       where adb is, if neither in PATH nor in the Android SDK
//   --frames    how many to time. 240 is once around the scene
//   --browser-args   more arguments for Chrome, separated by spaces
//   --dry       the GPU gets nothing to do, to try the command itself without one
//
// Needs Node, Chrome, npm (once, for PlayCanvas) and, for a phone, adb. Leave the
// computer or phone alone while it runs. Pages send their times here and go on
// to the next case by themselves.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MAX_DRIFT, MEASURES, atLimit, differences, drift, ratio, summarize } from './compare-time.mjs';
import { METHODS, PLAYCANVAS, addressOf, exportPack, fetchPlayCanvas, run, sceneName, serve, unpackTemplate } from './kit.mjs';

const text = { type: 'string' };
const { values: options } = parseArgs({ options: {
	editor: text, against: text, template: text, 'against-template': text, browser: text, serial: text, adb: text, output: text,
	on: { type: 'string', default: 'pc' }, rounds: { type: 'string', default: '3' }, only: { type: 'string', default: '' },
	frames: { type: 'string', default: '240' }, 'browser-args': { type: 'string', default: '' }, dry: { type: 'boolean', default: false },
} });
const rounds = Number(options.rounds);
const frames = Number(options.frames);
if (!options.editor || !['pc', 'phone', 'both'].includes(options.on) || !(rounds >= 1) || !(frames >= 1)) {
	console.error('usage: node time.mjs --editor <editor> [--against <editor>] [--on pc|phone|both] [--rounds <n>] [--only <text>] [--output <dir>]');
	process.exit(2);
}
const windows = process.platform === 'win32';
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
const output = path.resolve(options.output ?? path.join(os.tmpdir(), `scoreboard-time-${stamp}`));
fs.mkdirSync(output, { recursive: true });

// Not timed: the camera has just begun to show new views.
const SKIPPED_FRAMES = Math.min(30, frames);
const CASE_TIMEOUT_MS = 180000;
const SCENES = [
	{ n: 500, unique: 0, moving: 0 },
	{ n: 4000, unique: 0, moving: 0 },
	{ n: 4000, unique: 1, moving: 0 },
	{ n: 4000, unique: 1, moving: 1 },
];

function firstOf(what, files, hint) {
	const found = files.find((file) => file && fs.existsSync(file));
	if (!found) {
		throw new Error(`${what} was not found. ${hint}`);
	}
	return found;
}

// Templates and shaders have to come from the same version of the engine.
async function templateOf(editor) {
	const version = (await run(editor, ['--version']).catch(() => '')).trim().split('\n').at(-1).trim();
	const home = os.homedir();
	const roots = [path.join(path.dirname(editor), 'editor_data'),
		windows ? path.join(process.env.APPDATA ?? home, 'Godot')
			: process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Godot')
				: path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'godot')];
	for (const root of roots.map((r) => path.join(r, 'export_templates')).filter(fs.existsSync)) {
		const names = fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name, 'web_nothreads_release.zip')));
		const name = names.find((n) => version.startsWith(`${n}.`) || version === n) ?? (names.length === 1 && !version ? names[0] : null);
		if (name) {
			return path.join(root, name, 'web_nothreads_release.zip');
		}
	}
	throw new Error(`No web templates for ${editor} (${version || 'version unknown'}). Install them, or name one with --template`);
}

async function prepare(name, from, template) {
	const source = path.resolve(from);
	if (fs.statSync(source).isDirectory()) {
		return { template: path.join(source, 'template'), packs: source };
	}
	const directory = path.join(output, `build-${name}`);
	// Windows has a second program that waits and prints, beside the one with a window.
	const console = source.replace(/(?<!\.console)\.exe$/, '.console.exe');
	const editor = fs.existsSync(console) ? console : source;
	fs.mkdirSync(directory, { recursive: true });
	const [unpacked] = await Promise.all([
		unpackTemplate(template ? path.resolve(template) : await templateOf(editor), directory),
		...METHODS.map((method) => exportPack(editor, method, directory)),
	]);
	return { template: unpacked, packs: directory };
}

const pc = {
	name: 'pc',
	async start() {
		const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
		this.chrome = options.browser ?? firstOf('Chrome', [
			...roots.map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
			'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
		], 'Name it with --browser');
	},
	// Its own profile, so it is a program of its own that can be closed again, and
	// its flags apply. Without the display's limit, the interval is what a frame
	// costs. The last flag matters on laptops with two GPUs.
	open(url) {
		this.close();
		const profile = fs.mkdtempSync(path.join(output, 'chrome-'));
		this.child = spawn(this.chrome, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1296,820',
			'--window-position=40,40', '--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-extensions', '--disable-background-networking',
			'--disable-features=CalculateNativeWinOcclusion', '--force_high_performance_gpu',
			...options['browser-args'].split(' ').filter(Boolean), url], { stdio: 'ignore' });
		this.child.on('error', (e) => console.error(`Chrome did not start: ${e.message}`));
	},
	close() {
		this.child?.kill();
		this.child = null;
	},
	async state() {
		return null;
	},
};

const phone = {
	name: 'phone',
	command(...args) {
		return run(this.adb, [...(this.serial ? ['-s', this.serial] : []), ...args]);
	},
	async start() {
		const sdk = windows ? path.join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk') : path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk');
		const installed = path.join(process.env.ANDROID_HOME ?? sdk, 'platform-tools', windows ? 'adb.exe' : 'adb');
		this.adb = options.adb ?? (fs.existsSync(installed) ? installed : 'adb');
		const list = await run(this.adb, ['devices']).catch((e) => {
			throw new Error(`adb does not run (${e.message}). Name it with --adb`);
		});
		const devices = list.split('\n').slice(1).map((line) => line.trim().split(/\s+/)).filter(([serial, state]) => serial && state);
		const ready = devices.filter(([serial, state]) => state === 'device' && (!options.serial || serial === options.serial));
		if (ready.length !== 1) {
			throw new Error(`${ready.length ? 'More than one device: choose with --serial' : 'No phone is ready: connect it, unlock it and allow USB debugging'}. adb knows: ${devices.map((d) => d.join(' ')).join(', ') || 'none'}`);
		}
		this.serial = ready[0][0];
		this.model = (await this.command('shell', 'getprop', 'ro.product.model')).trim();
		console.log(`Phone: ${this.model}. Keep it unlocked, upright and untouched`);
	},
	// Through adb the phone sees this computer as localhost, which browsers trust
	// with WebGPU. Another address would need a certificate.
	async open(url) {
		const { port } = new URL(url);
		this.port = port;
		await this.command('reverse', `tcp:${port}`, `tcp:${port}`);
		await this.command('shell', 'am', 'start', '-n', 'com.android.chrome/com.google.android.apps.chrome.Main', '-a', 'android.intent.action.VIEW', '-d', url);
	},
	async close() {
		if (this.port) {
			await this.command('reverse', '--remove', `tcp:${this.port}`).catch(() => {});
		}
	},
	async state() {
		const [battery, thermal] = await Promise.all([this.command('shell', 'dumpsys', 'battery'), this.command('shell', 'dumpsys', 'thermalservice')]);
		return { battery_c: Number(battery.match(/temperature: (\d+)/)?.[1]) / 10, thermal_status: Number(thermal.match(/Thermal Status: (\d+)/)?.[1]) };
	},
};

const builds = {};
const wanted = { current: [options.editor, options.template], ...(options.against && { against: [options.against, options['against-template']] }) };
console.log('Preparing the builds ...');
const [playcanvas] = await Promise.all([fetchPlayCanvas(output), ...Object.entries(wanted).map(async ([name, [from, template]]) => {
	builds[name] = await prepare(name, from, template);
})]);

// Each round starts with another player, so that none always runs on a warm
// device or after the same one.
const players = [...Object.keys(wanted).flatMap((build) => METHODS.map((engine) => ({ engine, build, player: build === 'current' ? engine : `${engine}-against` }))),
	{ engine: 'playcanvas', player: 'playcanvas' }];
const plan = [];
for (let round = 0; round < rounds; round++) {
	for (const scene of SCENES) {
		for (let i = 0; i < players.length; i++) {
			const player = players[(i + round) % players.length];
			if (`${player.player}/${sceneName(scene)}`.includes(options.only)) {
				plan.push({ ...player, scene, round, id: String(plan.length) });
			}
		}
	}
}
if (!plan.length) {
	throw new Error(`No case contains "${options.only}"`);
}

async function playAll(device) {
	await device.start();
	const before = await device.state();
	const results = [];
	let done;
	const finished = new Promise((resolve) => { done = resolve; });
	let watchdog;
	const add = (item, answer) => {
		const problems = [...answer.errors];
		if (!problems.length && METHODS.includes(item.engine) && answer.info.renderer !== item.engine) {
			problems.push(`ran as ${answer.info.renderer}`);
		}
		if (!problems.length && !answer.result?.interval) {
			problems.push('no result');
		}
		results.push({ player: item.player, scene: sceneName(item.scene), round: item.round, ...answer, problems });
		const r = answer.result;
		console.log(`${device.name} ${results.length}/${plan.length}  ${problems.length ? 'FAIL' : 'ran '}  ${item.player}/${sceneName(item.scene)}  ${problems.length ? [...problems, ...answer.notes].join('\n      ') : `${r.interval.median.toFixed(2)} ms`}`);
	};
	const next = () => {
		clearTimeout(watchdog);
		const item = plan[results.length];
		if (!item) {
			return '/finished';
		}
		watchdog = setTimeout(async () => {
			add(item, { errors: [`no answer after ${CASE_TIMEOUT_MS / 1000} s`], info: {}, result: null, notes: [] });
			if (results.length === plan.length) {
				done();
			} else {
				await open();
			}
		}, CASE_TIMEOUT_MS);
		const { n, unique, moving } = item.scene;
		// Compiling pipelines ahead takes Forward+ over a minute at 60 FPS, and what
		// is timed is the time after that.
		return `${addressOf(item.engine, item.build)}?id=${item.id}&n=${n}&unique=${unique}&moving=${moving}&frames=${frames + SKIPPED_FRAMES}&skip=${SKIPPED_FRAMES}${options.dry ? '&dry' : ''}&warm_rounds=1000000${item.engine === 'playcanvas' ? '' : '&nowarm'}`;
	};
	const { server, port } = await serve({ builds, playcanvas, instrument: 'timer.js', cache: 'max-age=86400, immutable', answer: (request, response, pathname) => {
		if (pathname === '/start') {
			response.writeHead(302, { Location: next() }).end();
		} else if (pathname === '/finished') {
			response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!DOCTYPE html><title>Scoreboard</title><body style="font: 2em sans-serif">Done. You can close this tab.');
			done();
		} else if (pathname === '/result' && request.method === 'POST') {
			let body = '';
			request.on('data', (data) => { body += data; });
			request.on('end', () => {
				const { id, ...answer } = JSON.parse(body);
				const item = plan[results.length];
				// A page that was given up on may still answer.
				if (item?.id === id) {
					add(item, answer);
				}
				response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ next: item?.id === id ? next() : 'about:blank' }));
			});
		} else {
			return false;
		}
		return true;
	} });
	const open = () => device.open(`http://localhost:${port}/start`);
	try {
		await open();
		await finished;
	} finally {
		clearTimeout(watchdog);
		await device.close();
		server.closeAllConnections();
		server.close();
	}
	return { device: device.name, model: device.model, before, after: await device.state(), results };
}

function describe({ device, model, before, after, results }) {
	const lines = [`## ${device === 'pc' ? 'This computer' : model}`, ''];
	const info = results.find((r) => !r.problems.length)?.info;
	if (info) {
		lines.push(`${info.gpu || 'unknown GPU'}, ${info.browser}, ${info.width}x${info.height}, ${device === 'pc' ? 'no frame limit' : 'frames no faster than the screen'}`, '');
	}
	const warnings = [];
	lines.push('| Scene | Engine | FPS | Frame ms | CPU ms | GPU ms | Finished ms | Frame against PlayCanvas |', '|---|---|---|---|---|---|---|---|');
	const compared = [];
	const shortest = device === 'pc' ? 0 : Math.min(...results.filter((r) => !r.problems.length).map((r) => r.result.interval.median));
	for (const scene of new Set(results.map((r) => r.scene))) {
		const runsOf = (player) => results.filter((r) => r.scene === scene && r.player === player);
		const reference = runsOf('playcanvas');
		const summaries = {};
		for (const { player } of players) {
			const runs = runsOf(player);
			if (!runs.length) {
				continue;
			}
			for (const r of runs) {
				if (!r.problems.length && info) {
					r.problems.push(...differences(r.info, { ...info, objects: r.scene.split('-')[0] * 1, random: runs[0].info.random }));
				}
			}
			const mine = summaries[player] = summarize(runs);
			const cell = (m) => (mine[m] ? `${mine[m].value.toFixed(2)} (${mine[m].low.toFixed(2)}-${mine[m].high.toFixed(2)})` : '-');
			const good = runs.find((r) => !r.problems.length);
			const other = reference.find((r) => !r.problems.length);
			if (good && other && good.info.random !== other.info.random) {
				warnings.push(`${player}/${scene} is not PlayCanvas's scene`);
			}
			const theirs = summarize(reference);
			const against = player === 'playcanvas' ? null : ratio(mine, theirs, 'interval');
			const verdict = !against ? '' : atLimit(mine, theirs, shortest) ? 'both at the screen\'s limit' : `${against.value.toFixed(2)}x${against.clear ? '' : ' (not clear)'}`;
			lines.push(`| ${scene} | ${player} | ${mine.interval ? (1000 / mine.interval.value).toFixed(0) : '-'} | ${MEASURES.map(cell).join(' | ')} | ${verdict} |`);
			for (const r of runs.filter((x) => x.problems.length)) {
				warnings.push(`${player}/${scene}, round ${r.round + 1}: ${r.problems.join('; ')}`);
			}
		}
		const change = drift(reference);
		if (Math.abs(change) > MAX_DRIFT) {
			warnings.push(`${scene}: PlayCanvas itself changed by ${(change * 100).toFixed(0)}% between the first round and the last, so the device did`);
		}
		for (const method of METHODS.filter((m) => summaries[m] && summaries[`${m}-against`])) {
			compared.push(`| ${scene} | ${method} | ${MEASURES.map((m) => {
				const [a, b] = [summaries[method], summaries[`${method}-against`]];
				const r = ratio(a, b, m);
				if (r && m === 'interval' && atLimit(a, b, shortest)) {
					return 'both at the limit';
				}
				return r ? `${r.value.toFixed(2)}x${r.clear ? '' : ' (not clear)'}` : '-';
			}).join(' | ')} |`);
		}
	}
	if (compared.length) {
		lines.push('', '### --editor against --against, below 1 is faster', '', '| Scene | Renderer | Frame | CPU | GPU | Finished |', '|---|---|---|---|---|---|', ...compared);
	}
	if (before) {
		lines.push('', `Battery ${before.battery_c} C before, ${after.battery_c} C after; thermal status ${before.thermal_status} before, ${after.thermal_status} after (0 is cool).`);
		if (after.thermal_status > 0) {
			warnings.push('The phone was hot at the end and may have slowed down: let it cool and repeat');
		}
	}
	if (warnings.length) {
		lines.push('', '### Look at this first', '', ...warnings.map((w) => `- ${w}`));
	}
	return { lines, failed: results.some((r) => r.problems.length) };
}

console.log(`${plan.length} cases on each device, about ${Math.ceil(plan.length * 10 / 60)} minutes`);
const reports = [];
for (const device of [pc, phone].filter((d) => options.on === 'both' || options.on === d.name)) {
	try {
		reports.push(await playAll(device));
	} catch (e) {
		console.error(`${device.name}: ${e.message}`);
		process.exitCode = 1;
	}
}
const parts = [`# Scoreboard times, ${new Date().toISOString().slice(0, 10)}`, '', `PlayCanvas ${PLAYCANVAS}. The middle of ${rounds} round(s), and their range. A frame's numbers are medians of ${frames} frames.`, ''];
for (const report of reports) {
	const { lines, failed } = describe(report);
	parts.push(...lines, '');
	process.exitCode ||= failed ? 1 : 0;
}
fs.writeFileSync(path.join(output, 'time.md'), parts.join('\n'));
fs.writeFileSync(path.join(output, 'time.json'), JSON.stringify(reports, null, '\t'));
console.log(`\n${parts.join('\n')}\nEverything is in ${output}`);
process.exit();
