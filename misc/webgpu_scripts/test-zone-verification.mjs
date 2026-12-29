// node test-zone-verification.mjs [path/to/export.js]
// Requires Playwright and Chrome. The supplied script may be the full exported loader.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { chromium } = createRequire(path.resolve(process.env.GODOT_WEBGPU_TESTBED || '.', 'package.json'))('playwright');
const script = process.argv[2] || new URL('../../platform/web/js/engine/webgpu_zone.js', import.meta.url);
const browser = await chromium.launch({channel:'chrome', headless:true});
try {
	const page = await browser.newPage();
	await page.route('http://127.0.0.1/**', route => route.fulfill({
		body: '<!doctype html><title>Zone verification</title>', contentType: 'text/html'
	}));
	await page.goto('http://127.0.0.1/');
	await page.addScriptTag({content:fs.readFileSync(script, 'utf8')});
	const checks = await page.evaluate(async function () {
		const verify = window.Engine ? window.Engine.verifyWebGPUZone : WebGPUZone.verify;
		const results = [];
		function check(condition, label) {
			if (!condition) throw Error(label);
			results.push(label);
		}
		async function rejects(p, label) {
			let failed = false;
			try { await p; } catch (e) { failed = !!e.message; }
			check(failed, label);
		}
		const digest = async a => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),
			b => b.toString(16).padStart(2,'0')).join('');
		const size = 8388608;
		function make() {
			const a = new Uint8Array(size);
			a[0] = 12;
			a[size-1] = 31;
			return a;
		}
		const a = make();
		const hash = await digest(a);
		const job = verify(a, size, hash);
		check(a.byteLength === 0, 'Transfer on dispatch');
		const data = await job;
		check(data.length === size && await digest(data) === hash, 'Worker round trip');
		data[0] ^= 1;
		await rejects(verify(data, size, hash), 'Damaged zone rejected');
		await rejects(verify(make(), size-1, hash), 'Wrong length rejected');
		await rejects(verify(make(), size, 'bad'), 'Invalid digest rejected');
		const controller = new AbortController();
		const pending = verify(make(), size, hash, controller.signal);
		controller.abort();
		await rejects(pending, 'Cancel during transfer');
		await rejects(verify(make(), size, hash, controller.signal), 'Cancel before transfer');
		const small = new Uint8Array([1,2,3,4]);
		const view = small.subarray(1,3);
		const saved = verify(view, 2, await digest(view));
		small[1] = 0;
		check((await saved)[0] === 2, 'Inline result resists caller mutation');
		const WorkerClass = window.Worker;
		try {
			window.Worker = undefined;
			check((await verify(make(), size, hash)).length === size, 'No worker fallback');
			await rejects(verify(make(), size, '0'.repeat(64)), 'Inline corruption rejected');
			window.Worker = class { constructor() { throw Error('blocked'); } };
			check((await verify(make(), size, hash)).length === size, 'Blocked worker fallback');
			let retired = 0;
			window.Worker = class {
				terminate() { retired++; }
				postMessage() { throw Error('dispatch'); }
			};
			check((await verify(make(), size, hash)).length === size && retired === 1, 'Failed dispatch retires');
			window.Worker = class {
				terminate() { retired++; }
				postMessage() { queueMicrotask(() => this.onmessage({data:[]})); }
			};
			await rejects(verify(make(), size, hash), 'Malformed response rejected');
			check(retired === 2, 'Retired malformed worker');
			window.Worker = class {
				terminate() { retired++; }
				postMessage() { queueMicrotask(() => this.onerror()); }
			};
			await rejects(verify(make(), size, hash), 'Error after dispatch');
			check(retired === 3, 'Retired failed worker');
		} finally {
			window.Worker = WorkerClass;
		}
		return results;
	});
	assert.equal(checks.length, 16);
	console.log('PASS', checks.length, 'zone ownership and verification checks');
} finally {
	await browser.close();
}
