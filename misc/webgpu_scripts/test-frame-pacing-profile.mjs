// Contract checks for the optional diagnostic hooks. No browser scheduler is
// replaced in production; the fake scheduler lets exceptions propagate here.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installFramePacingProfile } from './profile-frame-pacing.mjs';
import { summarizeFramePacing } from './summarize-frame-pacing.mjs';

const nonGpu = vm.createContext({window: {requestAnimationFrame() {}}});
const originalScheduler = nonGpu.window.requestAnimationFrame;
vm.runInContext(`(${installFramePacingProfile.toString()})()`, nonGpu);
assert.equal(nonGpu.window.requestAnimationFrame, originalScheduler);
assert.equal(nonGpu.window.__godotFramePacingProfile, undefined);

const context = vm.createContext({setTimeout, clearTimeout});
vm.runInContext(`
    globalThis.window = globalThis;
    let next = 1, clock = 0;
    const callbacks = new Map();
    globalThis.performance = { timeOrigin: 1000, now: () => ++clock,
        mark: name => globalThis.observer.entries.push({entryType:'mark',name,startTime:++clock}) };
    globalThis.requestAnimationFrame = callback => {
        if (typeof callback !== 'function') throw new TypeError('callback required');
        const id = next++; callbacks.set(id, callback); return id;
    };
    globalThis.cancelAnimationFrame = id => callbacks.delete(id);
    globalThis.fire = id => { const callback = callbacks.get(id); callbacks.delete(id); return callback?.call(window, 42); };
    globalThis.GPUCanvasContext = class { getCurrentTexture() { return 'texture'; } };
    globalThis.GPUQueue = class {
        submit() { if (this.submitError) throw this.submitError; return 'submitted'; }
        onSubmittedWorkDone() { if (this.observeError) throw this.observeError; return new Promise((resolve, reject) => this.completions.push({ resolve, reject })); }
        completions = [];
    };
    globalThis.PerformanceObserver = class {
        static supportedEntryTypes = ['mark','longtask'];
        constructor() { globalThis.observer = this; this.entries = []; }
        observe() {}
        takeRecords() { return this.entries.splice(0); }
    };
`, context);
vm.runInContext(`(${installFramePacingProfile.toString()})({track_queue:true,capacity:100,mark_prefixes:['INPUT_ROUTE_'],console_prefixes:['ENGINE_BENCHMARK_PHASE ']});`, context);
const profile = context.__godotFramePacingProfile;
const queue = new context.GPUQueue(), canvas = new context.GPUCanvasContext();
profile.start();
assert.throws(() => context.requestAnimationFrame(null), /callback required/);
let called = false;
const canceled = context.requestAnimationFrame(() => { called = true; });
context.cancelAnimationFrame(canceled); context.fire(canceled); assert.equal(called, false);
const render = function(timestamp) {
    assert.equal(timestamp, 42); assert.ok(this.window === this);
    assert.equal(canvas.getCurrentTexture(), 'texture'); assert.equal(queue.submit([]), 'submitted'); return 7;
};
assert.equal(context.fire(context.requestAnimationFrame(render)), 7);
queue.completions.shift().resolve(); await Promise.resolve();
assert.equal(profile.report().rows.filter(r => r.kind === 'done').length, 1);
// A prior recording's completion cannot leak into a fresh recording.
context.fire(context.requestAnimationFrame(render)); profile.stop(); profile.start();
queue.completions.shift().resolve(); await Promise.resolve();
assert.equal(profile.report().rows.length, 0);
// A broken observer or rejected completion cannot break the rendering callback.
queue.observeError = new Error('observer failed');
assert.equal(context.fire(context.requestAnimationFrame(render)), 7);
assert.equal(profile.report().queueErrors, 1); delete queue.observeError;
context.fire(context.requestAnimationFrame(render));
queue.completions.shift().reject(new Error('device lost')); await Promise.resolve();
assert.equal(profile.report().queueErrors, 2);
const engineError = new Error('engine failed');
assert.throws(() => context.fire(context.requestAnimationFrame(() => { throw engineError; })), e => e === engineError);
const submitError = new Error('submit failed'); queue.submitError = submitError;
assert.throws(() => context.fire(context.requestAnimationFrame(render)), e => e === submitError);
delete queue.submitError;
// Callback exceptions restore the active frame association.
queue.submit([]); assert.equal(profile.report().rows.at(-1).kind, 'submit');
const outstanding = queue.completions.splice(0); for (const c of outstanding) c.resolve(); await Promise.resolve();
profile.start();
for (let i = 0; i < 130; i++) context.fire(context.requestAnimationFrame(() => {}));
assert.equal(profile.report().rows.length, 100); assert.equal(profile.report().dropped, 30);
profile.stop(); const count = profile.report().rows.length;
assert.equal(context.fire(context.requestAnimationFrame(render)), 7); assert.equal(profile.report().rows.length, count);
// Drain pending observer entries at stop, keep their source timestamps, and
// include completion notifications from every queue used in a rendered frame.
context.performance.mark('INPUT_ROUTE_before');
profile.start();
context.performance.mark('unrelated');
context.performance.mark('INPUT_ROUTE_walk');
const markTime = context.observer.entries.at(-1).startTime;
context.observer.entries.push({entryType:'longtask',startTime:context.performance.now(),duration:80});
vm.runInContext(`console.log('ENGINE_BENCHMARK_PHASE {"phase":"forest"}')`, context);
const secondQueue = new context.GPUQueue();
context.fire(context.requestAnimationFrame(() => {
    canvas.getCurrentTexture(); queue.submit([]); secondQueue.submit([]);
}));
const finishing = profile.finish();
queue.completions.shift().resolve(); secondQueue.completions.shift().resolve();
const final = await finishing;
assert.equal(final.pending, 0); assert.equal(final.rows.filter(r => r.kind === 'done').length, 2);
assert.equal(new Set(final.rows.filter(r => r.kind === 'done').map(r => r.queue)).size, 2);
assert.equal(final.marks.length, 2); assert.equal(final.marks[0].start, markTime);
assert.equal(final.tasks[0].duration, 80); assert.equal(final.timeOrigin, 1000);
assert.ok(final.rows.filter(r => r.kind === 'done').every(r => r.start >= r.queryEnd && r.queryEnd >= r.queryStart));
assert.equal(summarizeFramePacing(final).callbacks_with_completion, 1);
// A never-resolving observation is bounded and explicitly incomplete.
profile.start(); context.fire(context.requestAnimationFrame(render));
const incomplete = await profile.finish(0); assert.equal(incomplete.pending, 1);
const savedRows = incomplete.rows.length;
queue.completions.shift().resolve(); await Promise.resolve();
assert.equal(incomplete.rows.length, savedRows);
// One runaway callback cannot defeat storage bounds via nested API events.
profile.start();
context.fire(context.requestAnimationFrame(() => { for(let i=0;i<200;i++) canvas.getCurrentTexture(); }));
for(let i=0;i<150;i++) profile.mark('bounded');
profile.stop();
assert.equal(profile.report().rows[0].acquire.length, 64);
assert.equal(profile.report().droppedApiEvents, 136);
assert.equal(profile.report().marks.length, 100); assert.equal(profile.report().droppedMarks, 50);
profile.start();
for(let i=0;i<130;i++)context.fire(context.requestAnimationFrame(render));
const hung = await profile.finish(0);
assert.equal(hung.pending,100);assert.equal(hung.droppedQueueObservations,30);
for(const completion of queue.completions.splice(0))completion.resolve();await Promise.resolve();
profile.start();context.fire(context.requestAnimationFrame(render));
const oldFinish=profile.finish();profile.start();
queue.completions.shift().resolve();
await assert.rejects(oldFinish,/Recording changed/);
console.log(JSON.stringify({passed:true,checks:['callback contract','cancellation','native argument errors','observer failure isolation','recording boundaries','bounded storage','stopped recording','marker timestamps','observer drain','multiple queues','completion tail','completion timeout','nested storage limits','hung queue bounds','draining generation isolation']}));
