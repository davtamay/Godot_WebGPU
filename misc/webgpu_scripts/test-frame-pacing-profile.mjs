// Contract checks for the optional diagnostic hooks. No browser scheduler is
// replaced in production; the fake scheduler lets exceptions propagate here.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installFramePacingProfile } from './profile-frame-pacing.mjs';

const context = vm.createContext({});
vm.runInContext(`
    globalThis.window = globalThis;
    let next = 1, clock = 0;
    const callbacks = new Map();
    globalThis.performance = { now: () => ++clock };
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
    globalThis.PerformanceObserver = class { static supportedEntryTypes = []; };
`, context);
vm.runInContext(`(${installFramePacingProfile.toString()})({track_queue:true,capacity:100});`, context);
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
console.log(JSON.stringify({passed:true,checks:['callback contract','cancellation','native argument errors','observer failure isolation','recording boundaries','bounded storage','stopped recording']}));
