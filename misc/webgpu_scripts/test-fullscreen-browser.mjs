import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const { chromium } = createRequire(path.resolve(process.argv[2], 'package.json'))('playwright');
const configSource = fs.readFileSync(new URL('../../platform/web/js/engine/config.js', import.meta.url), 'utf8');
const html = `<!doctype html><style>canvas{width:300px;height:200px;background:#123}</style><canvas tabindex="0"></canvas>
<script>${configSource}
window.config = new InternalConfig({canvas:document.querySelector('canvas'),fullscreenOnFirstInteraction:true});
window.cleanup = config.installFullscreenOnInteraction();
window.pointerUps=0;document.querySelector('canvas').addEventListener('pointerup',()=>pointerUps++);
</script>`;
const server = http.createServer((request, response) => { response.setHeader('Content-Type', 'text/html'); response.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
let browser;
try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ hasTouch: true });
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(String(error)));
    await page.goto(url);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await page.evaluate(() => document.querySelector('canvas').dispatchEvent(new PointerEvent('pointerup', {button: 0})));
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false, 'Synthetic input cannot enter fullscreen');
    await page.touchscreen.tap(50, 50);
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('canvas'));
    assert.equal(await page.evaluate(() => pointerUps), 2, 'Original input still reaches the game');
    await page.evaluate(() => document.exitFullscreen());
    await page.touchscreen.tap(50, 50);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false, 'Exit must remain respected');
    await page.goto(url);
    await page.locator('canvas').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('canvas'));
    await page.evaluate(() => document.exitFullscreen());
    await page.goto(url);
    await page.evaluate(() => cleanup());
    await page.touchscreen.tap(50, 50);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false, 'Engine exit removes the pending listener');
    assert.deepEqual(errors, []);
    console.log('PASS: Chromium trusted touch/Enter fullscreen, synthetic-input rejection, input delivery, exit and cleanup.');
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
