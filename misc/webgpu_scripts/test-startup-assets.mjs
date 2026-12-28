import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const lib = fs.readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');
const Module = {};
const window = {};
let sent;
const GodotRuntime = { stringToHeap: (s, p, n) => {
    assert.ok(s.length < n);
    sent = s;
    return s.length;
} };
const api = vm.runInNewContext('({' + lib.slice(lib.indexOf('godot_js_webgpu_image_plan__deps:'), lib.indexOf('godot_js_webgpu_use_first_images__deps:')) + '})',
    { Module, window, GodotRuntime });
const read = (n = 16384) => api.godot_js_webgpu_image_plan(8, n);
const one = 'res://.godot/imported/test a-b.ctex';
const two = 'res://.godot/imported/second.ctex';
assert.equal(read(), 0);
window.__godotWebGPUStartup = { recordImages: true };
assert.equal(read(), 0);
Module.preinitializedWebGPUDevice = {};
assert.equal(read(), -1);
window.__godotWebGPUStartup = {};
assert.equal(read(), 0);
window.__godotWebGPUStartup.imageHints = [null, one, one, 'res://.godot/imported/../x.ctex', 'x.ctex', 'res://.godot/imported/a\nb.ctex', two];
assert.equal(read(), one.length + 1 + two.length);
assert.equal(sent, one + '\n' + two);
assert.equal(read(one.length + 1), one.length);
assert.equal(read(2), 0);
window.__godotWebGPUStartup.imageHints = Array(129).fill(one);
assert.equal(read(), 0);
console.log('PASS: image plan opt-in, absence, limits, order, deduplication and unsafe paths');
