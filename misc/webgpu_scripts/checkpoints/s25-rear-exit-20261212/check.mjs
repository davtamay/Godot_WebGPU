import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
const [nativeUrl, playwrightRoot, outputDir] = process.argv.slice(2);
if (!outputDir) throw new Error('Usage: node check.mjs NATIVE_BASE_URL PLAYWRIGHT_ROOT OUTPUT_DIR');
const {chromium} = createRequire(path.resolve(playwrightRoot,'package.json'))('playwright');
const url = new URL('rear-exit.html?touch&stress4&fidelity=high&outdoortrace',nativeUrl.replace(/\/?$/, '/')).href;
const root = path.resolve(outputDir);
await fs.mkdir(root,{recursive:true});
const browser=await chromium.launch({channel:'chrome',headless:true});
const report={url,errors:[],navigation:[],passed:false};
try {
    const context=await browser.newContext({viewport:{width:411,height:751},deviceScaleFactor:2,hasTouch:true});
    const page=await context.newPage();
    page.on('pageerror',e=>{report.errors.push(String(e));console.log('pageerror',String(e));});
    page.on('console',m=>{
        if (/STORMBREAK_(STATUS|EVENT|READY)/.test(m.text())) console.log(m.text().slice(0,330));
        if (/SCRIPT ERROR|GPUValidationError|Invalid CommandBuffer|device was lost|^ERROR:/.test(m.text())) report.errors.push(m.text());
    });
    page.on('framenavigated',frame=>{if(frame===page.mainFrame()) report.navigation.push(frame.url());});
    assert.equal((await page.goto(url)).status(),200);
    await page.getByRole('button',{name:'Run both sprints'}).tap({timeout:90000});
    await page.waitForURL('**/rear-exit-trace.html?**',{timeout:65000});
    const save=page.getByRole('button',{name:'Save both results'});
    await save.waitFor({timeout:105000});
    async function download() {
        const pending=page.waitForEvent('download'); await save.tap();
        const file=await pending; assert.equal(file.suggestedFilename(),'stormbreak-rear-exit-pacing.json');
        return JSON.parse(await fs.readFile(await file.path(),'utf8'));
    }
    const pair=await download();
    await fs.writeFile(root+'/desktop-pair.json',JSON.stringify(pair));
    assert.equal(pair.id,pair.control.id);assert.equal(pair.id,pair.trace.id);
    for (const r of [pair.control,pair.trace]) {
        assert.deepEqual(r.backing_px,[822,1502]);assert.ok(r.game.rows.length>100);
        assert.deepEqual(r.game.browser.visibility_events,[]);
        assert.ok(Math.max(...r.game.rows.map(a=>a[r.game.columns.indexOf('horizontal_speed')]))>7.4);
    }
    assert.equal(pair.control.engine_calls_ms,undefined);
    assert.ok(pair.trace.engine_calls_ms.length>100 && pair.trace.raf.some(r=>r.acquire.length && r.submit.length));
    await page.goto(url);
    await save.waitFor({timeout:30000});
    assert.deepEqual(await download(),pair);report.recovered=true;
    assert.deepEqual(report.errors,[]);report.passed=true;
} catch(e) {report.failure=String(e);process.exitCode=1;console.error(e);}
finally {await browser.close();await fs.writeFile(root+'/desktop-check.json',JSON.stringify(report,null,2));}
