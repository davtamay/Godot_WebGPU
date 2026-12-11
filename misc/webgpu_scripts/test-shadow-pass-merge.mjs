// Compare actual native-driver output with combining disabled/enabled. The
// fixture also changes camera/casters, atlas size, MSAA and light shadow state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { installRenderPassProfile } from './profile-render-passes.mjs';
import { installRenderTargetCapture } from './capture-render-targets.mjs';

const [source, dependencies, output, endpoint] = process.argv.slice(2);
// A separate immutable baseline export also permits shader/native A/B checks.
// Without it, retain the same-binary shadowpassmerge test and pass-count gate.
const baselineSource = process.env.GODOT_RENDER_FIXTURE_BASELINE;
assert.ok(source && dependencies && output, 'Usage: test-shadow-pass-merge.mjs EXPORT_OR_URL PLAYWRIGHT_ROOT NEW_OUTPUT [CDP_ENDPOINT]');
assert.ok(!fs.existsSync(output)); fs.mkdirSync(output, { recursive: true });
const { chromium } = createRequire(path.join(path.resolve(dependencies), 'package.json'))('playwright');
let server, browser, page, url = source;
const report = { source, baseline_source: baselineSource ?? null, passed: false, runs: [], errors: [], attached: !!endpoint };
if (baselineSource) {
    assert.match(baselineSource, /^https?:\/\//, 'A separate baseline needs a reachable immutable URL');
    assert.match(source, /^https?:\/\//, 'A separate candidate needs a reachable immutable URL');
    assert.notEqual(baselineSource, source, 'Separate-export comparisons need distinct sources');
}
if (process.env.GODOT_SHADOW_FIXTURE_RESUME) {
    const previous = JSON.parse(fs.readFileSync(process.env.GODOT_SHADOW_FIXTURE_RESUME, 'utf8'));
    assert.equal(previous.source, source, 'Resume requires the same immutable export and a report with source provenance');
    assert.equal(previous.baseline_source ?? null, report.baseline_source);
    assert.equal(previous.attached, report.attached);
    report.runs = previous.runs.filter(r => r.phases.length === 5 && r.profile?.results.length === 20);
    assert.ok(report.runs.length > 0 && report.runs.length < 4);
    assert.deepEqual(previous.errors, []);
    report.resumed = { source: process.env.GODOT_SHADOW_FIXTURE_RESUME, completed: report.runs.length, previous_failure: previous.failure };
}
const completed = report.runs.length;
const device = process.env.GODOT_SHADOW_FIXTURE_DEVICE ? JSON.parse(fs.readFileSync(process.env.GODOT_SHADOW_FIXTURE_DEVICE, 'utf8')) : null;
function foreground() {
    if (!device) return;
    assert.match(device.serial, /^[\w.:-]+$/);
    execFileSync('ssh', ['-F', device.ssh_config, device.host, `adb -s ${device.serial} shell am start -n com.android.chrome/com.google.android.apps.chrome.Main -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`], { timeout: 30000, stdio: 'pipe' });
}
if (!/^https?:/.test(source)) {
    assert.ok(!endpoint, 'An attached device requires a reachable URL');
    const root = fs.realpathSync(source);
    server = http.createServer((req, res) => {
        if (req.url === '/favicon.ico') return res.writeHead(204).end();
        const file = path.resolve(root, '.' + new URL(req.url, 'http://local').pathname);
        if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
        const types = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm' };
        const headers = { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
        const compressed = fs.existsSync(file + '.br'); if (compressed) headers['Content-Encoding'] = 'br';
        res.writeHead(200, headers); fs.createReadStream(file + (compressed ? '.br' : '')).pipe(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/game.html`;
}
try {
    if (endpoint) {
        const version = await (await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(10000) })).json();
        const ws = new URL(version.webSocketDebuggerUrl); ws.host = new URL(endpoint).host;
        browser = await chromium.connectOverCDP(ws.href, { noDefaults: true });
    } else browser = await chromium.launch({ channel: 'chrome', headless: true });
    for (const [index, enabled] of [false, true, true, false].entries()) {
        if (index < completed) { assert.equal(report.runs[index].enabled, enabled); continue; }
        foreground();
        page = endpoint ? await browser.contexts()[0].newPage() : await browser.newPage({ viewport: { width: 960, height: 540 } });
        foreground();
        // Supply the minimal fixture's icon without intercepting network traffic
        // (Playwright routing disables Chrome's HTTP cache).
        await page.addInitScript(() => {
            const add = () => {
                if (!document.head) return false;
                const icon = document.createElement('link'); icon.rel = 'icon';
                icon.href = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
                document.head.append(icon); return true;
            };
            if (!add()) { const observer = new MutationObserver(() => { if (add()) observer.disconnect(); }); observer.observe(document, { childList: true, subtree: true }); }
        });
        await page.bringToFront();
        await page.addInitScript(installRenderPassProfile); await page.addInitScript(installRenderTargetCapture);
        let ready = -1;
        const run = { enabled, phases: [] }; report.runs.push(run);
        page.on('console', message => {
            const text = message.text();
            fs.appendFileSync(path.join(output, 'console.jsonl'), JSON.stringify({ index, text, location: message.location() }) + '\n');
            if (text.startsWith('SHADOW_FIXTURE_READY ')) ready = JSON.parse(text.slice('SHADOW_FIXTURE_READY '.length)).phase;
            if (message.type() === 'error' || /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/.test(text)) report.errors.push({ index, text });
        });
        page.on('pageerror', e => report.errors.push({ index, text: String(e) }));
        const target = new URL(baselineSource && !enabled ? baselineSource : url);
        target.searchParams.set('shadowpassmerge', baselineSource ? '0' : enabled ? '1' : '0');
        run.url = target.href;
        await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 180000 });
        for (let phase = 0; phase < 5; phase++) {
            if (phase) { await page.locator('canvas').focus(); await page.keyboard.press(String(phase)); }
            const deadline = Date.now() + 300000;
            while (ready !== phase) {
                if (report.errors.length) throw Error('Fixture GPU/script error: ' + report.errors[0].text);
                if (Date.now() > deadline) throw Error('Fixture phase timeout: ' + phase);
                await page.waitForTimeout(100);
            }
            await page.waitForFunction(() => window.__godotWebGPUCompilesPending === 0 && !document.getElementById('godot-webgpu-preparing'), null, { timeout: 180000 });
            await page.evaluate(label => window.__godotRenderPassProfile.capture(label, 4), String(phase));
            await page.waitForFunction(() => !window.__godotRenderPassProfile.remaining && !window.__godotRenderPassProfile.inFlight);
            const targets = await page.evaluate(() => window.__godotCaptureRenderTargets());
            assert.ok(targets.some(t => t.format === 'depth16unorm' && t.nonzero > 100));
            assert.ok(targets.some(t => t.format === 'rgba16float' && t.nonzero > 100));
            run.phases.push({ phase, targets });
            console.log(JSON.stringify({ index, enabled, phase, targets: targets.map(t => ({ format: t.format, width: t.width, height: t.height, hash: t.sha256 })) }));
        }
        run.profile = await page.evaluate(() => JSON.parse(JSON.stringify(window.__godotRenderPassProfile)));
        assert.deepEqual(run.profile.errors, []);
        await page.screenshot({ path: path.join(output, `run-${index}.png`) });
        await page.close(); page = null;
        fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    }
    const canonical = run => run.phases.map(phase => phase.targets.map(t => `${t.format}:${t.width}:${t.height}:${t.sha256}`).sort());
    assert.deepEqual(canonical(report.runs[0]), canonical(report.runs[3]), 'Disabled controls differ');
    for (const run of report.runs.slice(1, 3)) assert.deepEqual(canonical(report.runs[0]), canonical(run), 'Candidate changed depth/HDR pixels');
    const work = run => run.profile.results.map(s => ({ label: s.label,
        direct: s.rows.reduce((n, r) => n + r.draws + r.indexed + r.indirect, 0),
        bundles: s.rows.reduce((n, r) => n + r.bundles, 0) }));
    for (const run of report.runs.slice(1)) assert.deepEqual(work(report.runs[0]), work(run), 'Draw/bundle execution changed');
    function shadowPassCount(run) {
        return run.profile.results.map(s => s.rows.filter(r => !r.colors.some(Boolean) && r.depth?.view?.texture?.format === 'depth16unorm').length);
    }
    report.shadow_pass_counts = report.runs.map(shadowPassCount);
    if (baselineSource) {
        for (const counts of report.shadow_pass_counts.slice(1)) assert.deepEqual(counts, report.shadow_pass_counts[0], 'Shader comparison changed shadow pass work');
    } else {
        assert.ok(Math.max(...report.shadow_pass_counts[1]) < Math.max(...report.shadow_pass_counts[0]), 'Native candidate did not combine shadow passes');
    }
    assert.deepEqual(report.errors, []);
    report.passed = true;
} catch (e) {
    report.failure = String(e); process.exitCode = 1; console.error(report.failure);
    if (page) try { report.failure_state = await Promise.race([page.evaluate(() => ({ now: performance.now(), hidden: document.hidden, startup: window.__godotWebGPUStartup, pending: window.__godotWebGPUCompilesPending, notice: document.getElementById('status-notice')?.textContent })), new Promise(resolve => setTimeout(() => resolve({ unavailable: true }), 5000))]); } catch {}
}
finally {
    await page?.close(); if (!endpoint) await browser?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, failure: report.failure, shadow_pass_counts: report.shadow_pass_counts, errors: report.errors.length }));
    if (endpoint) process.exit(report.passed ? 0 : 1);
}
