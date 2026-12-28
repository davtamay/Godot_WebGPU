// Run from any directory with node misc/webgpu_scripts/test-xr-foveation.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const api = {};
const context = vm.createContext({
    autoAddDeps() {},
    mergeInto: Object.assign,
    LibraryManager: { library: api },
});
for (const name of ['library_godot_webxr', 'library_godot_webxr_ext']) {
    const url = new URL('../../modules/webxr/native/' + name + '.js', import.meta.url);
    // Emscripten binds GodotWebXR inside methods to the exported $GodotWebXR.
    const source = fs.readFileSync(url, 'utf8')
        .replace('const GodotWebXR =', 'const exportsXR =')
        .replace('autoAddDeps(GodotWebXR,', 'autoAddDeps(exportsXR,')
        .replace('LibraryManager.library, GodotWebXR);', 'LibraryManager.library, exportsXR);');
    vm.runInContext(source, context, { filename: name });
}
const xr = context.GodotWebXR = api.$GodotWebXR;
const set = api.godot_webxr_set_fixed_foveation;
const get = api.godot_webxr_get_fixed_foveation;
const layer = xr.layer = { fixedFoveation: 0.2 };
xr.applyFixedFoveation(layer);
assert.equal(layer.fixedFoveation, 0.2, 'keep browser default before explicit request');
set(0.75);
assert.equal(get(), 0.75);
set(0);
assert.equal(get(), 0, 'zero must disable foveation on a live layer');
const replacement = xr.layer = { fixedFoveation: 0.3 };
xr.applyFixedFoveation(replacement);
assert.equal(get(), 0, 'zero persists after replacement');
set(2);
assert.equal(get(), 1);
set(-0.2);
assert.equal(get(), 0);
xr.layer = null;
set(0.4);
assert.equal(get(), 0.4);
xr.layer = Object.freeze({});
xr.applyFixedFoveation(xr.layer);
set(0);
assert.equal(get(), 0);
assert.ok(!('fixedFoveation' in xr.layer));
console.log('PASS WebXR foveation default, live reset, replacement, bounds, pending and unsupported layer');

// A separate quad-layer scenario checks fallback and ordering independently.
const layers = context.GodotWebXRLayers = api.$GodotWebXRLayers;
const warnings = [];
context.GodotRuntime = { error: message => warnings.push(message) };
context.XRRigidTransform = class {};
const panel = [0, 0, -1, 0, 0, 0, 1, 0.4, 0.2, 0, 0, 1, 0.9, 1, 512, 256];
const projection = xr.layer = { fixedFoveation: 0 };
xr.gpu_color_format = 'rgba8unorm';
xr.space = {};
const binding = xr.gpu_binding = {};
let active;
xr.session = { enabledFeatures: ['webgpu'], updateRenderState(state) { active = state.layers; } };
assert.equal(layers.create(0, panel), 0);
xr.session.enabledFeatures.push('layers');
binding.createQuadLayer = () => { throw new Error('unsupported'); };
assert.equal(layers.create(0, panel), 0);
assert.equal(warnings.length, 1);
let destroyed = 0;
binding.createQuadLayer = init => ({ ...init, opacity: 1, destroy() { destroyed++; } });
const id = layers.create(0, panel);
assert.ok(id > 0);
assert.equal(active[0], projection);
assert.equal(active[1].blendTextureSourceAlpha, true);
assert.equal(active[1].colorFormat, 'rgba8unorm');
assert.equal(active[1].viewPixelWidth, 512);
layers.destroy(id);
xr.session.updateRenderState = () => { throw new Error('too many layers'); };
assert.equal(layers.create(0, panel), 0);
assert.equal(destroyed, 2);
assert.equal(Object.keys(layers.layers).length, 0);
assert.equal(xr.spaceWarpGranted(), false);
xr.session.enabledFeatures.push('space-warp');
assert.equal(xr.spaceWarpGranted(), true);
console.log('PASS WebXR mock panel order, alpha, fallback, ownership and separate space warp grant');
