// Controlled fixed-scene A/B measurements. Gameplay and presentation must be
// measured separately; optional diagnostic readback never runs in timed windows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { installRenderPassProfile } from './profile-render-passes.mjs';
import { installRenderTargetCapture } from './capture-render-targets.mjs';

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const output = config.output, device = config.device;
assert.ok(!fs.existsSync(output), 'Use a new output directory');
assert.ok(config.baseline !== config.candidate);
assert.ok(config.poses > 0 && config.poses <= 9);
assert.ok(config.seconds >= 0 && config.seconds <= 60);
if (config.fidelity) assert.equal(config.seconds, 0, 'Readback fidelity and performance are separate runs');
fs.mkdirSync(output, { recursive: true });
const { chromium } = createRequire(path.join(config.dependencies, 'package.json'))('playwright');
const report = { config, passed: false, runs: [], errors: [], started: new Date().toISOString() };
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
const print = data => console.log(JSON.stringify(data));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let stopRequested = false, browser, page, original, trace, fixed = false;
process.on('SIGINT', () => { stopRequested = true; });
process.on('SIGTERM', () => { stopRequested = true; });
const checkStop = () => assert.ok(!stopRequested && !fs.existsSync(path.join(output, 'STOP')), 'Stopped; retaining partial evidence');
function adb(command, options = {}) {
    assert.match(device.serial, /^[\w.:-]+$/);
    return execFileSync('ssh', ['-F', device.ssh_config, device.host, `adb -s ${device.serial} ${command}`],
        { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, ...options });
}
function foreground() {
    if (device) adb('shell am start --windowingMode 1 -n com.android.chrome/com.google.android.apps.chrome.Main -a android.intent.action.MAIN -c android.intent.category.LAUNCHER');
}
function thermal() {
    if (!device) return null;
    const battery = adb('shell dumpsys battery'), sensors = adb('shell dumpsys thermalservice');
    const data = { at: Date.now(), battery_c: Number(battery.match(/^\s*temperature: (\d+)/m)?.[1]) / 10,
        status: Number(sensors.match(/Thermal Status: (\d+)/)?.[1]) };
    assert.ok(Number.isFinite(data.battery_c) && Number.isFinite(data.status), 'Missing thermal readings');
    return data;
}
const settings = [['system', 'user_rotation'], ['system', 'accelerometer_rotation'], ['global', 'stay_on_while_plugged_in'], ['system', 'screen_off_timeout']];
async function restore() {
    if (!device) return;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            if (fixed) { adb('shell cmd power set-fixed-performance-mode-enabled false'); fixed = false; }
            if (original) for (const [namespace, name] of settings) {
                adb(`shell settings put ${namespace} ${name} ${original[name]}`);
                assert.equal(adb(`shell settings get ${namespace} ${name}`).trim(), original[name]);
            }
            report.settings_restored = true; return;
        } catch (e) { report.restore_attempts ??= []; report.restore_attempts.push(String(e)); await sleep(2000); }
    }
    throw Error('Settings restoration failed; see restore.json');
}
function stopTrace(run) {
    if (!trace) return;
    adb(`shell perfetto --attach=${trace} --stop`, { timeout: 60000 });
    const file = `/data/misc/perfetto-traces/${trace}.pftrace`; trace = null;
    const compressed = adb(`exec-out gzip -c ${file}`, { encoding: null, timeout: 180000, maxBuffer: 128 * 1024 * 1024 });
    const bytes = gunzipSync(compressed, { maxOutputLength: 128 * 1024 * 1024 });
    assert.ok(bytes.length > 1000); fs.writeFileSync(path.join(output, run.trace), bytes);
    run.trace_bytes = bytes.length;
}
async function until(predicate, seconds, errors, progress) {
    const end = Date.now() + seconds * 1000;
    let nextProgress = Date.now() + 30000;
    while (!await predicate()) {
        checkStop(); assert.deepEqual(errors, []); assert.ok(Date.now() < end, 'Fixture timeout'); await sleep(250);
        if (progress && Date.now() >= nextProgress) {
            await progress(); nextProgress = Date.now() + 30000;
        }
    }
}
try {
    if (device) {
        assert.ok(!/^\s*showing=true\s*$/m.test(adb('shell dumpsys window policy')), 'Phone is locked');
        original = Object.fromEntries(settings.map(([ns, name]) => [name, adb(`shell settings get ${ns} ${name}`).trim()]));
        for (const value of Object.values(original)) assert.match(value, /^\d+$/);
        fs.writeFileSync(path.join(output, 'restore.json'), JSON.stringify(original));
        adb('shell settings put system user_rotation 1'); adb('shell settings put system accelerometer_rotation 0');
        adb('shell settings put global stay_on_while_plugged_in 7'); adb('shell settings put system screen_off_timeout 1800000');
        foreground();
        const version = await (await fetch(device.endpoint + '/json/version', { signal: AbortSignal.timeout(10000) })).json();
        report.browser = version.Browser;
        const ws = new URL(version.webSocketDebuggerUrl); ws.host = new URL(device.endpoint).host;
        browser = await chromium.connectOverCDP(ws.href, { noDefaults: true });
    } else browser = await chromium.launch({ channel: 'chrome', headless: true });
    for (const [index, candidate] of [false, true, true, false].entries()) {
        checkStop(); foreground();
        const run = { index, candidate, url: candidate ? config.candidate : config.baseline, phases: [], errors: [], interruptions: [] };
        report.runs.push(run); save();
        page = device ? await browser.contexts()[0].newPage() : await browser.newPage({ viewport: config.viewport ?? { width: 956, height: 538 } });
        foreground(); await page.bringToFront(); foreground();
        if (device && !config.fidelity) {
            const start = Date.now();
            while (true) {
                checkStop(); const t = thermal(); run.cooldown ??= []; run.cooldown.push(t);
                print({ index, stage: 'cooldown', ...t });
                if (Date.now() - start >= (config.cooldown_ms ?? 30000) && t.battery_c <= (config.max_start_c ?? 34) && t.status === 0) break;
                assert.ok(Date.now() - start < 600000, 'Cooldown timeout'); await sleep(15000);
            }
        }
        await page.addInitScript(() => {
            const log = console.log;
            console.log = function(...args) {
                const text = args.map(String).join(' ');
                if (text.startsWith('RENDER_COST_SAMPLE ')) {
                    const data = JSON.parse(text.slice(19)); data.page_ms = performance.now();
                    return log.call(this, 'RENDER_COST_SAMPLE ' + JSON.stringify(data));
                }
                return log.apply(this, args);
            };
            const add = () => { if (!document.head) return false; const icon = document.createElement('link'); icon.rel = 'icon'; icon.href = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'; document.head.append(icon); return true; };
            if (!add()) { const observer = new MutationObserver(() => { if (add()) observer.disconnect(); }); observer.observe(document, { childList: true, subtree: true }); }
            document.addEventListener('visibilitychange', () => console.log('RENDER_COST_VISIBILITY ' + document.hidden));
            window.__sceneCostTargets = [];
            const create = GPUDevice.prototype.createTexture;
            GPUDevice.prototype.createTexture = function(d) {
                const t = create.call(this, d);
                if (t.format === 'rgba16float') {
                    const key = `${t.width}:${t.height}:${t.sampleCount}`;
                    if (!window.__sceneCostTargets.includes(key)) window.__sceneCostTargets.push(key);
                }
                return t;
            };
        });
        if (config.profile) await page.addInitScript(installRenderPassProfile);
        if (config.fidelity) await page.addInitScript(installRenderTargetCapture);
        let ready = -1, collecting;
        page.on('console', message => {
            const text = message.text();
            fs.appendFileSync(path.join(output, 'console.jsonl'), JSON.stringify({ index, text }) + '\n');
            if (message.type() === 'error' || /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/.test(text)) run.errors.push(text);
            if (text.startsWith('RENDER_COST_READY ')) ready = JSON.parse(text.slice(18)).phase;
            if (text.startsWith('RENDER_COST_SETUP ')) run.setup = JSON.parse(text.slice(18));
            if (text.startsWith('RENDER_COST_SAMPLE ') && collecting) collecting.samples.push(JSON.parse(text.slice(19)));
            if (text === 'RENDER_COST_VISIBILITY true' && collecting) run.interruptions.push(Date.now());
        });
        page.on('pageerror', e => run.errors.push(String(e)));
        print({ index, stage: 'load', candidate });
        const url = new URL(run.url); url.searchParams.set('shadowpassmerge', '0');
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 180000 });
        await until(() => ready === 0, config.startup_timeout_seconds ?? 900, run.errors, async () => {
            const status = await page.evaluate(() => ({ hidden: document.hidden, pending: window.__godotWebGPUCompilesPending,
                downloads: window.__godotWebGPUStartup?.downloads?.map(d => ({ file: d.file, bytes: d.decoded_bytes, complete: !!d.body_end_ms })) }));
            print({ index, stage: 'startup', ...status });
        });
        run.ready_viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, screen_width: screen.width, hidden: document.hidden }));
        if (device) {
            assert.ok(run.ready_viewport.width > run.ready_viewport.height, 'Physical comparison requires landscape Chrome');
            assert.ok(run.ready_viewport.width >= run.ready_viewport.screen_width * 0.8, 'Chrome must occupy the full screen width');
            assert.equal(run.ready_viewport.hidden, false);
        }
        if (device && config.fixed_performance) {
            fixed = true; adb('shell cmd power set-fixed-performance-mode-enabled true');
        }
        if (device && config.perfetto_config) {
            trace = `scenecost-${Date.now()}-${index}`; run.trace = trace + '.pftrace';
            adb(`shell -T 'perfetto --txt -c - --detach=${trace} -o /data/misc/perfetto-traces/${trace}.pftrace'`, { input: fs.readFileSync(config.perfetto_config, 'utf8') });
            adb(`shell perfetto --is_detached=${trace}`);
        }
        for (let phase = 0; phase < config.poses; phase++) {
            if (phase) { ready = -1; await page.locator('canvas').focus(); await page.keyboard.press(String(phase + 1)); }
            await until(() => ready === phase, 120, run.errors);
            await page.waitForFunction(() => window.__godotWebGPUCompilesPending === 0 && !document.getElementById('godot-webgpu-preparing'), null, { timeout: 180000 });
            await sleep(2000);
            const row = { phase, samples: [], before: thermal() }; run.phases.push(row);
            if (config.seconds > 0) {
                collecting = row;
                row.start = await page.evaluate(name => { performance.mark(name); return { name, now: performance.now(), timeOrigin: performance.timeOrigin, hidden: document.hidden }; }, `SCENE_COST_${index}_${phase}_begin`);
                assert.equal(row.start.hidden, false);
                const end = Date.now() + config.seconds * 1000;
                while (Date.now() < end) { checkStop(); assert.deepEqual(run.errors, []); await sleep(250); }
                row.end = await page.evaluate(name => { performance.mark(name); return { name, now: performance.now(), hidden: document.hidden }; }, `SCENE_COST_${index}_${phase}_end`);
                collecting = null;
                assert.equal(row.end.hidden, false);
                assert.ok(row.samples.length >= config.seconds * 3, 'Missing timing samples');
                assert.ok(row.samples.every(s => s.phase === phase && s.gpu_ms > 0), 'Invalid GPU samples');
            }
            row.after = thermal();
            if (config.profile) {
                await page.evaluate(label => window.__godotRenderPassProfile.capture(label, 8), String(phase));
                await page.waitForFunction(() => !window.__godotRenderPassProfile.remaining && !window.__godotRenderPassProfile.inFlight);
            }
            if (config.fidelity) {
                row.targets = await page.evaluate(() => window.__godotCaptureRenderTargets());
                assert.ok(row.targets.some(t => t.format === 'rgba16float' && t.nonzero > 100), 'No nonempty HDR target captured');
                if (run.setup?.spots > 0) assert.ok(row.targets.some(t => t.format === 'depth16unorm' && t.nonzero > 100), 'No shadow atlas captured');
            }
            await page.screenshot({ path: path.join(output, `run-${index}-pose-${phase}.png`) });
            print({ index, phase, samples: row.samples.length, gpu_median_ms: row.samples.map(s => s.gpu_ms).sort((a, b) => a - b)[Math.floor(row.samples.length / 2)], thermal: row.after }); save();
        }
        run.observation = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, targets: window.__sceneCostTargets, hidden: document.hidden }));
        if (config.profile) { run.profile = await page.evaluate(() => JSON.parse(JSON.stringify(window.__godotRenderPassProfile))); assert.deepEqual(run.profile.errors, []); }
        stopTrace(run);
        if (fixed) { adb('shell cmd power set-fixed-performance-mode-enabled false'); fixed = false; }
        assert.deepEqual(run.errors, []); assert.deepEqual(run.interruptions, []);
        run.passed = true; save(); await page.close(); page = null;
    }
    for (const run of report.runs.slice(1)) assert.deepEqual(run.observation, report.runs[0].observation, 'Viewport/target mismatch');
    if (config.fidelity) {
        const key = run => run.phases.map(p => p.targets.map(t => `${t.format}:${t.width}:${t.height}:${t.sha256}`).sort());
        assert.deepEqual(key(report.runs[3]), key(report.runs[0]), 'Baseline repeat differs; temporal effects require a same-frame fidelity comparison');
        assert.deepEqual(key(report.runs[2]), key(report.runs[1]), 'Candidate repeat differs; temporal effects require a same-frame fidelity comparison');
        for (const run of report.runs.slice(1)) assert.deepEqual(key(run), key(report.runs[0]), 'Fixed-scene HDR/depth differ');
    }
    report.passed = true;
} catch (e) { report.failure = String(e); print({ failure: report.failure }); }
finally {
    try { stopTrace(report.runs.at(-1)); } catch (e) { report.errors.push('Trace cleanup: ' + e); }
    try { await page?.close(); if (!device) await browser?.close(); } catch (e) { report.errors.push('Browser cleanup: ' + e); }
    try { await restore(); } catch (e) { report.errors.push(String(e)); }
    if (report.errors.length) report.passed = false;
    report.finished = new Date().toISOString(); save(); print({ passed: report.passed, settings_restored: report.settings_restored, output });
    process.exit(report.passed ? 0 : 1);
}
