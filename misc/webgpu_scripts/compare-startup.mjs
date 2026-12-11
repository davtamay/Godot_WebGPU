// Counterbalanced startup observations on an authorized physical Android device.
// This does not clear browser caches or claim GPU/presentation performance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AndroidBrowserSession, bounded } from './android-browser-session.mjs';

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.ok(config.baseline !== config.candidate && config.output && config.dependencies && config.device);
for (const url of [config.baseline, config.candidate]) assert.match(url, /^https:\/\//);
assert.ok(!fs.existsSync(config.output), 'Use a new output directory');
fs.mkdirSync(config.output, { recursive: true });
const report = { config, passed: false, runs: [], scope: 'Startup observations after one warmup per build, ABBA order, existing browser caches and normal clocks; not cold-cache or GPU execution/presentation evidence' };
const save = () => fs.writeFileSync(path.join(config.output, 'report.json'), JSON.stringify(report, null, 2));
const session = new AndroidBrowserSession(config.device, save);
report.device = session.report;
let stopped = false;
const interrupt = () => { stopped = true; };
process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
const check = () => assert.ok(!stopped && !fs.existsSync(path.join(config.output, 'STOP')), 'Stopped; preserving results and restoring phone');
const { chromium } = createRequire(path.join(config.dependencies, 'package.json'))('playwright');
try {
    const page = await session.open(chromium);
    page.setDefaultTimeout(180000);
    let current;
    page.on('pageerror', error => current?.errors.push(String(error)));
    page.on('console', message => {
        if (message.type() === 'error' || /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/.test(message.text())) current?.errors.push(message.text());
    });
    await page.addInitScript(() => {
        if (typeof GPUDevice === 'undefined') return;
        window.__startupModuleProbe = { calls: 0, code_bytes: 0, cpu_ms: 0 };
        const create = GPUDevice.prototype.createShaderModule;
        GPUDevice.prototype.createShaderModule = function (desc) {
            const start = performance.now();
            try { return create.call(this, desc); }
            finally {
                window.__startupModuleProbe.calls++;
                window.__startupModuleProbe.code_bytes += desc.code.length;
                window.__startupModuleProbe.cpu_ms += performance.now() - start;
            }
        };
    });
    for (const [index, candidate] of [false, true, false, true, true, false].entries()) {
        check();
        current = { index, candidate, warmup: index < 2, errors: [], cooldown: [] };
        report.runs.push(current); save();
        const coolDeadline = Date.now() + (config.cooldown_timeout_ms ?? 600000);
        const maxStart = config.max_start_c ?? 32;
        assert.ok(Number.isFinite(maxStart) && maxStart >= 20 && maxStart <= 40);
        let stable = 0;
        while (stable < 2) {
            check(); assert.ok(Date.now() < coolDeadline, 'Device did not cool within the allowed interval');
            const health = session.health(); current.cooldown.push(health); save();
            stable = health.thermal_status === 0 && health.battery_c <= maxStart ? stable + 1 : 0;
            console.log(JSON.stringify({ cooling_for_run: index, ...health, stable }));
            if (stable < 2) await new Promise(resolve => setTimeout(resolve, 15000));
        }
        current.before = current.cooldown.at(-1);
        assert.equal(current.before.thermal_status, 0, 'Thermal throttling invalidates comparison');
        session.foreground();
        await page.goto(candidate ? config.candidate : config.baseline, { waitUntil: 'domcontentloaded' });
        await bounded((async () => {
            const end = Date.now() + 180000;
            for (;;) {
                check(); assert.ok(Date.now() < end, 'Startup deadline'); assert.deepEqual(current.errors, []);
                const ready = await bounded(page.evaluate(() => !!document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0 &&
                    !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing') &&
                    (window.__godotWebGPUPackPending === undefined || window.__godotWebGPUPackPending === 0)), 10000, 'Device readiness');
                if (ready) break;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            Object.assign(current, await page.evaluate(() => ({ ready_ms: performance.now(), pack: window.__godotWebGPUPackStats,
                startup: window.__godotWebGPUStartup, module_calls: window.__startupModuleProbe,
                layout: { width: innerWidth, height: innerHeight, canvas: [document.querySelector('canvas').width, document.querySelector('canvas').height], hidden: document.hidden },
                driver: window.__godotWebGPUPerf })));
        })(), 190000, 'Device startup');
        assert.ok(current.layout.width > current.layout.height && !current.layout.hidden);
        assert.ok(current.pack.compiled > 0);
        assert.equal(current.pack.failed, 0);
        // Counters publish after a frame window, which can follow readiness.
        // Preserve the readiness timestamp before waiting for this diagnostic.
        await page.waitForFunction(() => window.__godotWebGPUPerf !== undefined, null, { timeout: 15000 });
        current.driver = await page.evaluate(() => window.__godotWebGPUPerf);
        assert.equal(current.driver.sync_compiles_during_background, 0);
        assert.deepEqual(current.errors, []);
        // Unload the engine before SSH thermal sampling and the next iteration.
        await page.goto('about:blank');
        current.after = session.health();
        assert.equal(current.after.thermal_status, 0);
        current.passed = true; save();
        console.log(JSON.stringify({ index, candidate, warmup: current.warmup, ready_ms: current.ready_ms,
            calls: current.module_calls.calls, modules_reused: current.pack.modules_reused || 0 }));
        await new Promise(resolve => setTimeout(resolve, config.cooldown_ms ?? 5000));
    }
    const measured = report.runs.filter(run => !run.warmup);
    for (const run of measured) {
        assert.deepEqual(run.layout, measured[0].layout, 'Viewport changed between measurements');
        assert.equal(run.pack.compiled, measured[0].pack.compiled, 'Different prepared pipeline coverage');
    }
    report.passed = true;
} catch (error) { report.failure = String(error); console.error(error); }
finally {
    save(); await session.close();
    if (session.report.cleanup_errors.length) report.passed = false;
    save(); process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    process.exitCode = report.passed ? 0 : 1;
}
