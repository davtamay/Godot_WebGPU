import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installSteadyClock } from './steady-clock.mjs';

// A page whose real frames take a random time and whose loading takes `loading` frames.
class Page {
    real = 1234.5;
    due = [];

    constructor(fps, origin = 1.7e12 + 0.7) {
        const page = this;
        this.window = vm.createContext({ console, setImmediate });
        Object.assign(this.window, {
            performance: { now: () => (page.real += 0.0123), timeOrigin: origin },
            requestAnimationFrame: (callback) => page.due.push(callback),
            reportError: (error) => { page.error = error; },
        });
        vm.runInContext(`var window = globalThis; class Crypto {} var crypto = new Crypto(), Module = {}, finish = [];
            class GPUDevice {
                createRenderPipelineAsync() { return new Promise((done) => finish.push(done)); }
                createComputePipelineAsync() { return this.createRenderPipelineAsync(); }
                createBuffer() { return 'buffer'; }
            }`, this.window);
        vm.runInContext(`(${installSteadyClock})(${fps})`, this.window);
    }

    run(code) {
        return vm.runInContext(code, this.window);
    }

    // Real frames until the promise is there.
    async until(promise) {
        let done = false;
        promise.then(() => { done = true; });
        for (let i = 0; !done; i++) {
            assert.ok(i < 5000, 'The page must get there');
            this.frame();
            await new Promise(setImmediate);
        }
    }

    frame() {
        this.real += 5 + Math.random() * 200;
        for (const callback of this.due.splice(0)) callback(this.real);
    }
}

async function play(loading, compiling) {
    const page = new Page(60);
    page.run('var early = 0; const before = () => { early++; requestAnimationFrame(before); }; before();');
    for (let i = 0; i < loading; i++) page.frame();
    assert.equal(page.run('early'), loading + 1);
    assert.ok(page.run('performance.now()') > 1234, 'The real time, before the engine is there');
    assert.equal(page.run('__steadyClock.running()'), false);
    page.run(`Module['callMain'] = (value) => value + 1;`);
    for (let i = 0; i < loading; i++) page.frame();
    assert.equal(page.run('Module.callMain(1)'), 2);
    // A game: its seed comes from the clock, and it moves by the time between two frames.
    page.run(`var start = performance.timeOrigin + performance.now(), last = start, place = 0, frames = 0, holding = 0, log = [];
        const ticks = (at) => Math.floor(at * 1e3) - Math.floor(start * 1e3);
        const step = () => {
            __godotWebGPUHoldPending = holding;
            if (holding) {
                holding--;
                requestAnimationFrame(step);
                return;
            }
            const at = performance.timeOrigin + performance.now();
            const passed = ticks(at) - ticks(last);
            last = at;
            place += passed;
            frames++;
            if (passed) log.push(passed);
            requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
        var seed = [Date.now(), new Date().getTime(), Math.random(), ...crypto.getRandomValues(new Uint32Array(3))];`);
    page.frame();
    for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
        page.run(`new GPUDevice().${name}()`);
        for (let i = 0; i < compiling; i++) page.frame();
        assert.equal(page.run('frames'), 1, 'No frame runs while pipelines compile');
        page.run('finish.pop()()');
        await new Promise(setImmediate);
    }
    // The engine reads the time 0 as "never".
    assert.ok(Math.abs(page.run('place') - 16666.5) < 1, 'The first frame is not at 0');
    // The engine may hold frames back, and says so in the frame itself: the game runs nothing.
    page.run(`holding = ${compiling}`);
    for (let i = 0; i < compiling; i++) page.frame();
    assert.equal(page.run('frames'), 1);
    await page.until(page.run('__steadyClock.runTo(1000)'));
    const first = page.run('place');
    for (let i = 0; i < 20; i++) page.frame();
    assert.equal(page.run('place'), first, 'Nothing moves between two actions');
    await page.until(page.run('__steadyClock.runTo(1500)'));
    return JSON.parse(page.run('JSON.stringify([place, seed, log, __steadyClock.time()])'));
}

const quick = await play(2, 1), slow = await play(40, 70);
assert.deepEqual(quick, slow);
assert.equal(quick[0], 1500000);
assert.equal(quick[2].length, 90);
assert.ok(quick[2].every((passed) => passed === 16666 || passed === 16667));

// The engine adds the time to the moment the page was opened, a number so large that a double
// only holds quarters of a microsecond. It has to count the same microseconds all the same.
const counted = async (origin, real) => {
    const page = new Page(60, origin);
    page.real = real;
    page.run(`Module.callMain = () => {}; Module.callMain(); var counted = [];
        const count = () => { counted.push(Number(BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)) / 1000n)); requestAnimationFrame(count); };
        count();`);
    await page.until(page.run('__steadyClock.runTo(2000)'));
    const list = JSON.parse(page.run('JSON.stringify(counted)'));
    return list.map((value) => value - list[0]);
};
const expected = Array.from({ length: 121 }, (_, tick) => Math.round(tick * 1e6 / 60));
for (let i = 0; i < 100; i++) {
    assert.deepEqual(await counted(1.7e12 + Math.random() * 1e11, Math.random() * 1e5), expected);
}

// The engine draws its first frame inside main(). If it holds that one back it notes the time,
// and takes 0 for "not holding": it would never say that the hold is over.
const held = new Page(60);
held.run(`let opened, since = 0, compiles = 3;
    const micro = () => Math.floor((performance.timeOrigin + performance.now()) * 1e3) - opened;
    const iterate = () => {
        if (compiles > 0) {
            compiles--;
            since = since || micro();
            __godotWebGPUHoldPending = 1;
        } else if (since) {
            since = 0;
            __godotWebGPUHoldPending = 0;
        }
        requestAnimationFrame(iterate);
    };
    Module.callMain = () => {
        opened = Math.floor((performance.timeOrigin + performance.now()) * 1e3);
        for (let i = 0; i < 5; i++) new GPUDevice().createBuffer();
        iterate();
        started = micro();
    };
    var started;
    Module.callMain();`);
assert.equal(held.run('started'), 16667, 'Some time has passed before the first frame');
await held.until(held.run('__steadyClock.runTo(100)'));
assert.ok(Math.abs(held.run('__steadyClock.time()') - 100) < 0.001);

// Whether it held that frame back depends on what compiles, so a game must not notice: its
// frames come at the same times, and there are as many of them.
const starting = async (compiles) => {
    const page = new Page(60);
    page.run(`var opened, compiles = ${compiles}, frames = [];
        const iterate = () => {
            __godotWebGPUHoldPending = compiles > 0 ? compiles-- : 0;
            if (!__godotWebGPUHoldPending) frames.push(Math.round((performance.now() - opened) * 1e3));
            requestAnimationFrame(iterate);
        };
        Module.callMain = () => { opened = performance.now(); new GPUDevice().createBuffer(); iterate(); };
        Module.callMain();`);
    await page.until(page.run('__steadyClock.runTo(500)'));
    return JSON.parse(page.run('JSON.stringify(frames)'));
};
const free = await starting(0);
assert.equal(free.length, 30);
assert.equal(free[0], 16667);
for (const compiles of [1, 2, 20]) assert.deepEqual(await starting(compiles), free, 'A held first frame is not lost');

// A pipeline that starts to compile in the last frame is still waited for.
const late = new Page(60);
late.run('Module.callMain = () => {}; Module.callMain();');
late.run('var drawn = 0; const draw = () => { drawn++; requestAnimationFrame(draw); }; draw(); __godotWebGPUCompilesPending = 1;');
let there = false;
late.run('__steadyClock.runTo(100)').then(() => { there = true; });
for (let i = 0; i < 50; i++) late.frame();
await new Promise(setImmediate);
assert.equal(there, false);
late.run('__godotWebGPUCompilesPending = 0');
await late.until(late.run('__steadyClock.runTo(100)'));
late.run('__steadyClock.release()');
const drawn = late.run('drawn');
for (let i = 0; i < 5; i++) late.frame();
assert.ok(late.run('drawn') >= drawn + 4, 'Released, it draws again');

// The main thread looks at the clock all the while it waits for another one. How often says how
// busy the computer is, so it must not show.
const waits = new Page(60);
waits.run('Module.callMain = () => { for (let i = 0; i < 300000; i++) performance.now(); }; const opened = performance.timeOrigin; var origin = opened; Module.callMain(); var at = performance.now();');
assert.ok(waits.run('at % 1000') < 0.001, 'Looking at the clock does not move it');

// Nor does a first frame that takes a slow computer half a minute.
const busy = new Page(60);
busy.run('Module.callMain = () => { performance.now(); }; Module.callMain(); var at = 0; requestAnimationFrame(() => { hang(); at = performance.now(); });');
busy.window.hang = () => { busy.real += 30000; };
busy.frame();
assert.ok(Math.abs(busy.run('at % 1000') - 16.667) < 0.001, 'A slow frame takes no longer than others');

// What sleeps by waiting for the time in a loop gets out, the time never goes back, and a callback that throws stops nothing.
assert.ok(late.run('{ const from = performance.now(); let looks = 0; while (performance.now() - from < 250) looks++; looks; }') < 9000000);
const slept = late.run('performance.now()');
late.frame();
const woke = late.run('performance.now()');
assert.ok(woke > slept && woke < slept + 40);
late.run('requestAnimationFrame(() => { throw new Error("mine"); }); var after = 0; requestAnimationFrame(() => { after = 1; }); var never = 0; cancelAnimationFrame(requestAnimationFrame(() => { never = 1; }));');
late.frame();
assert.deepEqual([late.error.message, late.run('after'), late.run('never')], ['mine', 1, 0]);
assert.equal(late.run('new Date(0).getTime() + (new Date() instanceof Date ? 1 : 0)'), 1);
console.log('PASS: every run has the same time, the same random numbers and the same frames');
