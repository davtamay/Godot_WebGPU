// Startup timeline for synchronous pipeline creation.
//
// cold-visit.mjs counts pipelines created synchronously while background
// compiles run. This tool asks whether they cost the player anything: when
// each one is created, how long the browser's GPU process takes to get past
// it, which engine frame it lands in, and where all of that sits relative to
// the first usable frame (the engine's loading screen,
// #godot-webgpu-preparing, being removed).
//
// GPU-process cost: right before and right after each synchronous create the
// hook asks the queue for onSubmittedWorkDone. The GPU process handles
// commands in order, so the second promise cannot resolve before the create
// has been processed (compiled) on the thread that also presents frames. The
// difference between the two resolutions is the create's own cost on that
// thread. It is an upper bound when other commands land in between.
//
// Usage (from a directory whose package.json provides playwright):
//   node startup-sync-timeline.mjs <export_dir> <out.json> [runs] [seconds]
// Env: QUERY (extra URL parameters), THROTTLE (CPU slowdown factor, a
// rough stand-in for a slower device), WARM=1 (second visit in the same
// profile, so the browser's pipeline cache is warm), BOOT_ARGS.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const dir = path.resolve(process.argv[2] ?? '.');
const outFile = process.argv[3] ?? 'startup-sync-timeline.json';
const runs = Number(process.argv[4] ?? 3);
const seconds = Number(process.argv[5] ?? 25);
const warm = process.env.WARM === '1';
const types = {
	'.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm',
	'.pck': 'application/octet-stream', '.png': 'image/png', '.json': 'application/json',
};
const server = http.createServer((req, res) => {
	const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	const file = path.join(dir, rel === '/' ? 'index.html' : rel);
	if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404);
		res.end();
		return;
	}
	res.writeHead(200, {
		'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Embedder-Policy': 'require-corp',
		'Cache-Control': 'no-store',
	});
	res.end(fs.readFileSync(file));
});
const base = await new Promise((resolve) => {
	server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});

function hooks() {
	const T = () => performance.now();
	const s = window.__sync = { creates: [], frames: [], cover: {}, asyncRows: [], holdTrace: [], asyncCreates: 0, asyncDone: 0, pending: 0, errors: [] };
	const D = GPUDevice.prototype;
	for (const name of ['createRenderPipeline', 'createComputePipeline']) {
		const original = D[name];
		D[name] = function (d) {
			const label = d.label || (d.layout && d.layout.label) || '?';
			const row = { label, kind: name, t: T(), pending: s.pending, frame: s.frames.length };
			let before = null;
			try {
				before = this.queue.onSubmittedWorkDone();
			} catch (e) { /* device not ready */ }
			const t0 = T();
			const result = original.call(this, d);
			row.call_ms = T() - t0;
			if (before) {
				const after = this.queue.onSubmittedWorkDone();
				before.then(() => { row.before_done = T(); });
				after.then(() => { row.after_done = T(); });
			}
			s.creates.push(row);
			return result;
		};
	}
	for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
		const original = D[name];
		D[name] = function (d) {
			s.pending++;
			s.asyncCreates++;
			const consts = (st) => (st && st.constants ? Object.keys(st.constants).length : 0);
			const row = { label: d.label || (d.layout && d.layout.label) || '?', t: T(), vc: consts(d.vertex), fc: consts(d.fragment) + consts(d.compute) };
			s.asyncRows.push(row);
			const p = original.call(this, d);
			const done = () => { s.pending--; s.asyncDone++; row.done = T(); };
			p.then(done, done);
			return p;
		};
	}
	const gct = GPUCanvasContext.prototype.getCurrentTexture;
	GPUCanvasContext.prototype.getCurrentTexture = function () {
		s.frames.push(T());
		return gct.call(this);
	};
	// The init script runs before the document exists: poll for the screen.
	const watch = setInterval(() => {
		const hold = window.__godotWebGPUHoldPending;
		const compiles = window.__godotWebGPUCompilesPending;
		const last = s.holdTrace[s.holdTrace.length - 1];
		if (!last || last.hold !== hold || last.compiles !== compiles) {
			s.holdTrace.push({ t: T(), hold, compiles });
		}
		const box = document.getElementById('godot-webgpu-preparing');
		if (box && !s.cover.shown) {
			s.cover.shown = T();
		}
		if (!box && s.cover.shown && !s.cover.removed) {
			s.cover.removed = T();
			clearInterval(watch);
		}
	}, 10);
}

async function visit(context, query) {
	const page = await context.newPage();
	const problems = [];
	const lines = [];
	const keep = process.env.CONSOLE_RE ? new RegExp(process.env.CONSOLE_RE) : null;
	page.on('console', (m) => {
		const t = m.text();
		if (keep && keep.test(t)) {
			lines.push(t);
		}
		if (m.type() === 'error' || /device was lost|compiled synchronously while/i.test(t)) {
			problems.push(t.slice(0, 200));
		}
	});
	page.on('pageerror', (e) => problems.push('pageerror: ' + String(e).slice(0, 200)));
	if (Number(process.env.THROTTLE ?? 1) > 1) {
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.THROTTLE) });
	}
	await page.addInitScript(hooks);
	await page.goto(`${base}/index.html${query}`, { waitUntil: 'load' });
	await page.waitForTimeout(seconds * 1000);
	const data = await page.evaluate(() => ({
		...window.__sync,
		startup: window.__godotWebGPUStartup ? window.__godotWebGPUStartup.marks : null,
		pack: window.__godotWebGPUStartup ? window.__godotWebGPUStartup.pipeline_preparation : null,
	}));
	await page.close();
	return { ...data, problems, lines };
}

function summarize(d) {
	const frames = d.frames;
	const removed = d.cover.removed ?? null;
	const firstUsable = removed === null ? null : frames.find((t) => t >= removed) ?? null;
	const gapAfter = (i) => (i + 1 < frames.length ? frames[i + 1] - frames[i] : null);
	const creates = d.creates.filter((c) => c.pending > 0).map((c) => {
		// The engine frame the create was issued in: frames[frame - 1] began it.
		const f = c.frame - 1;
		return {
			label: c.label,
			t_ms: +c.t.toFixed(1),
			vs_cover_removed_ms: removed === null ? null : +(c.t - removed).toFixed(1),
			background_pending: c.pending,
			call_ms: +c.call_ms.toFixed(2),
			gpu_thread_ms: c.after_done && c.before_done ? +(c.after_done - c.before_done).toFixed(1) : null,
			frame_index: f,
			frame_interval_ms: f >= 0 && gapAfter(f) !== null ? +gapAfter(f).toFixed(1) : null,
		};
	});
	const gaps = [];
	for (let i = 0; i + 1 < frames.length; i++) {
		const g = frames[i + 1] - frames[i];
		if (g > 50) {
			gaps.push({ at_ms: +frames[i].toFixed(1), gap_ms: +g.toFixed(1), vs_cover_removed_ms: removed === null ? null : +(frames[i] - removed).toFixed(1) });
		}
	}
	// What the player sees right after the loading screen: the frames of
	// the next three seconds.
	const after = removed === null ? [] : frames.filter((t) => t >= removed && t <= removed + 3000);
	let afterMax = 0;
	let afterSlow = 0;
	for (let i = 0; i + 1 < after.length; i++) {
		const g = after[i + 1] - after[i];
		afterMax = Math.max(afterMax, g);
		if (g > 50) {
			afterSlow++;
		}
	}
	return {
		after_cover_frames: after.length,
		after_cover_max_interval_ms: +afterMax.toFixed(1),
		after_cover_intervals_over_50_ms: afterSlow,
		first_frame_ms: frames.length ? +frames[0].toFixed(1) : null,
		cover_shown_ms: d.cover.shown ? +d.cover.shown.toFixed(1) : null,
		cover_removed_ms: removed === null ? null : +removed.toFixed(1),
		first_usable_frame_ms: firstUsable === null ? null : +firstUsable.toFixed(1),
		frames: frames.length,
		hold_trace: d.holdTrace.map((h) => ({ t: +h.t.toFixed(1), hold: h.hold, compiles: h.compiles })),
		async_compiles: d.asyncRows.map((a) => ({ label: a.label, vc: a.vc, fc: a.fc, t: +a.t.toFixed(1), done: a.done ? +a.done.toFixed(1) : null })),
		background_compiles: d.asyncCreates,
		all_sync_creates: d.creates.length,
		sync_during_background: creates,
		gaps_over_50_ms: gaps,
		startup_marks: d.startup,
		problems: d.problems,
		console: d.lines,
	};
}

const query = process.env.QUERY ? `?${process.env.QUERY}` : '';
const extra = (process.env.BOOT_ARGS ?? '').split(' ').filter(Boolean);
const results = [];
for (let r = 0; r < runs; r++) {
	// A fresh profile per run: the browser's pipeline cache starts empty.
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-timeline-'));
	const context = await chromium.launchPersistentContext(profile, {
		channel: 'chrome', headless: false, viewport: { width: 1280, height: 720 },
		args: ['--force-high-performance-gpu', ...extra],
	});
	let data = await visit(context, query);
	if (warm) {
		data = await visit(context, query);
	}
	await context.close();
	fs.rmSync(profile, { recursive: true, force: true });
	const s = summarize(data);
	results.push(s);
	console.log(`run ${r + 1}: cover removed ${s.cover_removed_ms} ms, first usable frame ${s.first_usable_frame_ms} ms, `
		+ `${s.sync_during_background.length} sync during background, gaps>50ms ${s.gaps_over_50_ms.length}`);
	for (const c of s.sync_during_background) {
		console.log(`  ${c.label}: t=${c.t_ms} (cover ${c.vs_cover_removed_ms}) gpu-thread ${c.gpu_thread_ms} ms, frame interval ${c.frame_interval_ms} ms, pending ${c.background_pending}`);
	}
	for (const p of s.problems) {
		console.log('  problem: ' + p);
	}
}
fs.writeFileSync(outFile, JSON.stringify({ export: dir, query, warm, runs: results }, null, 1));
server.close();
