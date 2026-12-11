import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../platform/web/js/engine/config.js', import.meta.url), 'utf8');
function fixture({ enabled = true, permitted = true, reject = false, legacy = false } = {}) {
    const listeners = new Map();
    const state = { calls: 0 };
    const canvas = {
        addEventListener(type, fn) { listeners.set(type, fn); },
        removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    };
    const request = function () {
        assert.equal(this, canvas);
        state.calls++;
        return reject ? Promise.reject(new Error('Denied')) : legacy ? undefined : Promise.resolve();
    };
    canvas[legacy ? 'webkitRequestFullscreen' : 'requestFullscreen'] = request;
    const navigator = { userActivation: { isActive: true } };
    const document = { fullscreenEnabled: permitted };
    const context = { navigator, document, console };
    vm.runInNewContext(source + '\nglobalThis.Config = InternalConfig;', context);
    const config = new context.Config({ canvas, fullscreenOnFirstInteraction: enabled });
    const cleanup = config.installFullscreenOnInteraction();
    const fire = (type, overrides = {}) => listeners.get(type)?.({ type, isTrusted: true, button: 0, key: 'Enter', ...overrides });
    return { state, listeners, navigator, document, cleanup, fire };
}

for (const options of [{ enabled: false }, { permitted: false }]) {
    const f = fixture(options); f.fire('pointerup'); assert.equal(f.state.calls, 0); assert.equal(f.listeners.size, 0);
}
{
    const f = fixture();
    assert.equal(f.state.calls, 0, 'Never request fullscreen merely on page load');
    f.fire('pointerup', { isTrusted: false });
    f.fire('pointerup', { button: 2 });
    for (const key of ['Escape', 'Tab', 'Shift', 'Control', 'Alt', 'Meta']) f.fire('keydown', { key });
    f.fire('keydown', { repeat: true }); f.fire('keydown', { ctrlKey: true });
    f.navigator.userActivation.isActive = false; f.fire('pointerup');
    assert.equal(f.state.calls, 0);
    f.navigator.userActivation.isActive = true; f.fire('pointerup');
    assert.equal(f.state.calls, 1); assert.equal(f.listeners.size, 0);
    f.fire('keydown'); assert.equal(f.state.calls, 1, 'Never trap the user after exiting fullscreen');
}
for (const options of [{}, { reject: true }, { legacy: true }]) {
    const f = fixture(options); f.fire('keydown'); await Promise.resolve(); await Promise.resolve();
    assert.equal(f.state.calls, 1); assert.equal(f.listeners.size, 0);
}
{
    const f = fixture(); f.cleanup(); f.fire('pointerup'); assert.equal(f.state.calls, 0);
    const already = fixture(); already.document.fullscreenElement = {}; already.fire('pointerup'); assert.equal(already.state.calls, 0);
}
console.log('PASS: opt-in fullscreen waits for a trusted activation, handles denial, cleans up and respects exit.');
