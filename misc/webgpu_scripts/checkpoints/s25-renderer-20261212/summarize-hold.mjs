import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const order = [false,true,true,false,true,false,false,true];
export function summarize(data) {
    assert.equal(data.meta.kind, 'fixed_laboratory_hold');
    assert.equal(data.meta.engine, '58abe1ba3dde203c63107b024b653b51865aa628');
    assert.equal(data.meta.profile, 'Stress 4x');
    assert.equal(data.meta.tier, 'high');
    assert.equal(data.meta.caps.driver, 'webgpu');
    assert.equal(data.meta.measure_s, 6);
    assert.equal(data.rows.length, 2);
    const windows = data.rows.flatMap(row => row.windows);
    const initial = windows[0].before;
    assert.ok(Math.hypot(initial.player[0]-3.4, initial.player[2]+42.8) < .1, 'Wrong laboratory position');
    assert.deepEqual(windows.map(w => w.value), order);
    assert.ok(initial.fidelity.ssil && initial.fidelity.spot_shadows && initial.fidelity.msaa === 4);
    for (const w of windows) {
        const r = w.result;
        assert.ok(r.frames > 0 && r.sampled_ms >= 6000 && r.p95_ms <= r.max_ms);
        assert.ok(Math.abs(r.frames * 1000 / r.sampled_ms - r.fps) < .001);
        assert.ok(Math.abs(r.wall_ms - r.first_callback_ms - r.sampled_ms) < .001);
        assert.equal(r.visibility_changes, 0);
        if (w.value) assert.ok(r.gpu_ms > 0); else assert.equal(r.gpu_ms, null);
        for (const state of [w.before,w.after]) {
            assert.equal(state.lab_ready,true);
            assert.deepEqual(state.fidelity, initial.fidelity);
            assert.equal(state.lights,8);
            assert.equal(state.shadowed_lights,8);
            assert.equal(state.browser.inputs,0);
            assert.equal(state.browser.visibility,'visible');
            assert.equal(state.browser.visibility_changes,initial.browser.visibility_changes);
            assert.deepEqual(state.browser.backing_px, data.meta.browser.backing_px);
            assert.equal(state.yaw, initial.yaw);
            for (const key of ['player','camera']) {
                assert.ok(Math.hypot(...state[key].map((v,i)=>v-initial[key][i])) < .02, 'Hold drift: '+key);
            }
        }
    }
    const modes = [false,true].map(enabled => {
        const rows = windows.filter(w => w.value === enabled).map(w => w.result);
        const total = key => rows.reduce((a,r) => a+r[key],0);
        return {enabled, fps:1000*total('frames')/total('sampled_ms'), frames:total('frames'),
            ms:total('sampled_ms'), over_50:total('over_50'), max_ms:Math.max(...rows.map(r=>r.max_ms))};
    });

    const adjacentPairs = [];
    for (let i=0; i<windows.length; i+=2) {
        const [a,b] = windows.slice(i,i+2);
        assert.notEqual(a.value,b.value);
        const on = a.value ? a.result : b.result, off = a.value ? b.result : a.result;
        adjacentPairs.push({windows:[i+1,i+2],first:a.value?'on':'off',
            on_minus_off_fps:on.fps-off.fps,
            on_minus_off_p95_ms:on.p95_ms-off.p95_ms,
            on_minus_off_over50_per_s:1000*(on.over_50/on.sampled_ms-off.over_50/off.sampled_ms)});
    }
    return {modes, adjacentPairs, timeline:windows.map(w=>({timing:w.value,
        start_s:(w.result.start_us-windows[0].result.start_us)/1e6,
        fps:w.result.fps, p95_ms:w.result.p95_ms, slow:w.result.over_50, gpu_ms:w.result.gpu_ms}))};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const data = JSON.parse(await fs.readFile(process.argv[2],'utf8'));
    console.log(JSON.stringify(summarize(data),null,2));
}
