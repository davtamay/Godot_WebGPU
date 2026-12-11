import assert from 'node:assert/strict';
import { AndroidBrowserSession, bounded } from './android-browser-session.mjs';

// A disconnected controller cannot restore persistent Android settings. The
// session must never write them, including during partial setup and cleanup.
const original = { fixed: 'default', user_rotation: '0', accelerometer_rotation: '1', screen_off_timeout: '600000' };
function fixture() {
    const session = new AndroidBrowserSession({ ssh_config: 'unused', host: 'test', serial: 'test' });
    const state = { ...original };
    const calls = [];
    session.adb = (...args) => {
        calls.push(args);
        const command = args.join(' ');
        if (command === 'get-state') return 'device';
        if (command === 'shell dumpsys window policy') return 'showing=false';
        if (command === 'shell settings list system') return Object.entries(state).map(([k, v]) => `${k}=${v}`).join('\n');
        if (command === 'shell wm fixed-to-user-rotation') return state.fixed;
        if (command === 'shell getprop ro.product.model') return 'test-model';
        if (command === 'shell dumpsys battery') return 'temperature: 320';
        if (command === 'shell dumpsys thermalservice') return 'Thermal Status: 0';
        if (command === 'forward --list') return 'another-device tcp:9222 localabstract:chrome_devtools_remote';
        if (command === 'forward --remove tcp:9222') return '';
        throw new Error('Unexpected or mutating ADB command: ' + command);
    };
    return { session, state, calls };
}
{
    const { session, state } = fixture();
    session.inspectDevice();
    assert.deepEqual(session.report.original_settings, original);
    await session.close();
    assert.deepEqual(state, original);
    assert.deepEqual(session.report.after_settings, original);
    assert.equal(session.report.display_settings_policy, 'preserve');
    assert.equal(session.report.display_settings_changed, false);
    assert.deepEqual(session.report.cleanup_errors, []);
}
{
    const { session, state } = fixture();
    await assert.rejects(session.open(), /CDP port belongs to another forward/);
    await session.close();
    assert.deepEqual(state, original, 'Partial setup must leave display settings alone');
    assert.deepEqual(session.report.cleanup_errors, []);
}
{
    const { session, state } = fixture();
    session.inspectDevice();
    session.page = { close: async () => { throw new Error('Disconnected page'); } };
    let disconnected = false, tunnelKilled = false;
    session.browser = { close: async () => { disconnected = true; } };
    session.tunnel = { kill: () => { tunnelKilled = true; } };
    session.ownsForward = true;
    session.adb = () => { throw new Error('Phone unreachable'); };
    await session.close();
    assert.equal(disconnected, true);
    assert.equal(tunnelKilled, true);
    assert.deepEqual(state, original, 'Lost connection cannot leave a runner-imposed landscape lock');
    assert.equal(session.report.cleanup_errors.length, 4);
    assert.equal(session.report.after_settings, undefined);
}
{
    const { session, state } = fixture();
    session.inspectDevice();
    // Respect a user changing rotation while a benchmark is connected.
    state.accelerometer_rotation = '0';
    await session.close();
    assert.equal(state.accelerometer_rotation, '0');
    assert.equal(session.report.after_settings.accelerometer_rotation, '0');
}
{
    const { session, calls } = fixture();
    await session.close();
    assert.equal(calls.length, 0, 'No device operations when setup never started');
}
await assert.rejects(bounded(new Promise(() => {}), 5, 'Stalled CDP'), /Stalled CDP timed out/);
assert.equal(await bounded(Promise.resolve('ready'), 100, 'Ready'), 'ready');
console.log('PASS: Android display settings preserved through setup failure, disconnection and cleanup; bounded CDP operations');
