import assert from 'node:assert/strict';
import { AndroidBrowserSession, bounded } from './android-browser-session.mjs';

// Fault injection: cleanup must attempt every restoration even after an earlier
// tab or settings operation fails, and verify actual values before reporting success.
const original = { fixed: 'default', user_rotation: '0', accelerometer_rotation: '1', screen_off_timeout: '600000' };
function fixture(fail = '') {
    const session = new AndroidBrowserSession({ ssh_config: 'unused', host: 'test', serial: 'test' });
    const state = { fixed: 'enabled', user_rotation: '1', accelerometer_rotation: '0', screen_off_timeout: '3600000' };
    const calls = [];
    session.report.original_settings = { ...original };
    session.settingsChanged = true;
    session.health = () => ({ thermal_status: 0 });
    session.systemSettings = () => ({ ...state });
    session.adb = (...args) => {
        calls.push(args);
        if (args[1] === 'wm') {
            if (args.length === 3) return state.fixed;
            state.fixed = args[3]; return '';
        }
        assert.deepEqual(args.slice(0, 4), ['shell', 'settings', 'put', 'system']);
        if (args[4] === fail) throw new Error('Injected restore failure');
        state[args[4]] = args[5]; return '';
    };
    return { session, state, calls };
}
{
    const { session, state } = fixture();
    await session.close();
    assert.deepEqual(state, original);
    assert.equal(session.report.settings_restored, true);
    assert.deepEqual(session.report.cleanup_errors, []);
}
{
    const { session, state } = fixture('user_rotation');
    session.page = { close: async () => { throw new Error('Disconnected page'); } };
    let disconnected = false;
    session.browser = { close: async () => { disconnected = true; } };
    await session.close();
    assert.equal(disconnected, true);
    assert.equal(state.fixed, original.fixed);
    assert.equal(state.accelerometer_rotation, original.accelerometer_rotation);
    assert.equal(state.screen_off_timeout, original.screen_off_timeout);
    assert.equal(session.report.settings_restored, false);
    assert.equal(session.report.cleanup_errors.length, 3);
}
{
    const { session, calls } = fixture();
    session.settingsChanged = false;
    await session.close();
    assert.equal(calls.length, 0, 'Do not restore settings that were never changed');
}
await assert.rejects(bounded(new Promise(() => {}), 5, 'Stalled CDP'), /Stalled CDP timed out/);
assert.equal(await bounded(Promise.resolve('ready'), 100, 'Ready'), 'ready');
console.log('PASS: Android restoration, disconnected page, failed setting and bounded CDP operations');
