(() => {
    'use strict';
    const trace = location.pathname.endsWith('/rear-exit-trace.html');
    const role = trace ? 'trace' : 'control';
    const runId = trace ? location.hash.slice(1) : crypto.randomUUID();
    const now = () => performance.now();
    const engines = [];
    let active = false, ready = false, requested = false, moving = false, turning = false, done = false;
    let bridge, anchor, pair, pending, watchdog;
    const userMarks = [];
    if (trace) {
        installFramePacingProfile({capacity: 12000, track_queue: false});
        window.rearPacingWrap = nativeCallback => function (...args) {
            if (!active) return nativeCallback.apply(this, args);
            const start = now();
            try { return nativeCallback.apply(this, args); }
            finally { if (engines.length < 12000) engines.push([start, now()]); }
        };
    }

    const box = document.createElement('aside');
    box.style.cssText = 'position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#11252c;color:white;padding:7px 11px;border-radius:6px;font:14px system-ui;max-width:90vw;width:max-content';
    const status = document.createElement('span');
    status.textContent = 'Loading rear-exit sprint…';
    box.append(status);
    function button(label, act) {
        const el = document.createElement('button');
        el.textContent = label; el.hidden = true;
        el.style.cssText = 'margin-left:6px;font:inherit;padding:5px';
        el.onclick = act; box.append(el); return el;
    }
    document.body.append(box);
    const go = button('Run both sprints', begin);
    const resume = button('Resume traced sprint', () => navigate(pending));
    const felt = button('Felt lag', () => userMarks.push(now()));
    const save = button('Save both results', () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(pair)], {type:'application/json'}));
        const a = document.createElement('a'); a.href = url; a.download = 'stormbreak-rear-exit-pacing.json';
        document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
    });
    function fail(message) {
        done = true; active = false; clearTimeout(watchdog);
        go.hidden = felt.hidden = true; status.textContent = 'Capture stopped. ' + message;
    }
    const database = new Promise((resolve, reject) => {
        const req = indexedDB.open('stormbreak-rear-exit-pacing-v1', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('runs');
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    async function storage(key, value) {
        const db = await database;
        return new Promise((resolve,reject) => {
            const tx = db.transaction('runs', value === undefined ? 'readonly' : 'readwrite');
            const store = tx.objectStore('runs');
            const request = value === undefined ? store.get(key) : store.put(value,key);
            tx.oncomplete = () => resolve(request.result); tx.onerror = tx.onabort = () => reject(tx.error);
        });
    }
    function show(result) {
        pair = result; save.hidden = false;
        status.textContent = 'Both sprints saved.';
    }
    function navigate(id) {
        const next = new URL('rear-exit-trace.html', location.href);
        next.search = location.search; next.hash = id; location.assign(next);
    }
    let storageReady = false;
    async function recover() {
        if (trace) {
            const control = await storage(runId + '/control');
            if (!control || control.id !== runId) throw Error('Open the main test link to run the control first.');
            const existing = await storage(runId + '/pair');
            if (existing) { done = true; show(existing); return; }
        } else {
            const last = await storage('latest');
            if (last) { const existing = await storage(last + '/pair'); if (existing) show(existing); }
            pending = await storage('pending');
            resume.hidden = !pending || !!(await storage(pending + '/pair'));
        }
        storageReady = true; offer();
    }
    function offer() {
        if (!ready || !storageReady || requested || done) return;
        if (trace) begin();
        else { if (!pair) status.textContent = 'Ready.'; go.hidden = false; }
    }
    function key(code, down) {
        const names = {Enter:'Enter', KeyW:'w', KeyD:'d', ShiftLeft:'Shift'};
        const canvas = document.querySelector('canvas');
        canvas.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup',
            {code, key:names[code], bubbles:true, cancelable:true, location:code === 'ShiftLeft' ? 1 : 0}));
    }
    function begin() {
        if (requested || done) return;
        requested = true; go.hidden = resume.hidden = save.hidden = true;
        status.textContent = trace ? '2/2 · Traced sprint' : '1/2 · Control sprint';
        document.querySelector('canvas').focus();
        key('Enter', true); setTimeout(() => key('Enter', false), 50);
        watchdog = setTimeout(() => fail('The rear exit was not reached. Reload to retry.'), 90000);
    }
    function startMovement() {
        if (moving || done) return;
        moving = true; felt.hidden = false;
        if (trace) {
            if (!window.__godotFramePacingProfile) { fail('WebGPU profiling is unavailable.'); return; }
            window.__godotFramePacingProfile.start(); active = true;
        }
        key('ShiftLeft',true); key('KeyW',true);
    }
    function route(state) {
        if (!requested || done || !moving || turning || !state.started || state.position[2] > -64) return;
        turning = true;
        // Match the original route's turn to the right behind the station and release near z=-95.
        const untilTurn = Math.max(0, (83 + state.position[2]) * 1000 / 7.5);
        setTimeout(() => {
            key('KeyD',true);
            setTimeout(() => {
                key('KeyD',false);
                setTimeout(() => {
                    key('KeyW',false); key('ShiftLeft',false);
                    setTimeout(() => {
                        if (!bridge?.mark || done) { if (!done) fail('The game marker is unavailable.'); return; }
                        // The game takes its clock reading synchronously inside mark(), before deferred serialization.
                        const before = now();
                        bridge.clickTime = before;
                        bridge.mark();
                        anchor = [before, now()];
                    },450);
                },770);
            },1000);
        },untilTurn);
    }
    const log = console.log;
    console.log = function (...args) {
        const result = log.apply(this,args), msg = args[0];
        if (typeof msg !== 'string') return result;
        if (msg.startsWith('STORMBREAK_STATUS ')) {
            const state = JSON.parse(msg.slice('STORMBREAK_STATUS '.length));
            if (!state.started && !ready) { ready = true; setTimeout(offer,0); }
            if (state.started) route(state);
        } else if (requested && msg.startsWith('STORMBREAK_EVENT ')) {
            const event = JSON.parse(msg.slice('STORMBREAK_EVENT '.length));
            if (event.event === 'mission_start' && !event.replay) setTimeout(startMovement,0);
        }
        return result;
    };
    async function finish(game) {
        if (done || !requested || !anchor) return;
        done = true; active = false; clearTimeout(watchdog); felt.hidden = true;
        const profile = trace ? window.__godotFramePacingProfile : null;
        profile?.stop();
        const end = anchor[1], start = end - 8300;
        const inside = row => row[1] >= start && row[0] <= end;
        const capture = {id:runId, role, game, anchor_ms:anchor, user_marks_ms:userMarks, mode:'automatic rear exit',
            backing_px:[document.querySelector('canvas').width, document.querySelector('canvas').height],
            game_wasm:'7c0cc74350302c01547ee8f1203b8a19fc5bac31207e8fa29824c42bf54c71c5'};
        if (profile) {
            const p = profile.report();
            capture.engine_calls_ms = engines.filter(inside);
            capture.raf = p.rows.filter(r => r.kind === 'raf' && inside([r.start,r.end]));
            capture.other_api = p.rows.filter(r => r.kind !== 'raf' && inside([r.start,r.end]));
            capture.long_tasks = p.tasks.filter(t => inside([t.start,t.start+t.duration]));
            capture.loss = [p.dropped,p.droppedApiEvents,p.droppedTasks,engines.length === 12000];
            capture.track_queue = p.trackQueue;
        }
        if (!game.rows.length || game.renderer !== 'webgpu' || game.profile !== 'Stress 4x' || game.tier !== 'high'
            || !game.fidelity.ssil || !game.fidelity.spot_shadows || game.fidelity.msaa !== 4)
            throw Error('The intended workload was not captured.');
        const z = game.rows.at(-1)[game.columns.indexOf('pz')];
        if (z > -87 || z < -103) throw Error('Route missed the measured rear area (z ' + z.toFixed(1) + ').');
        if (trace && (!capture.engine_calls_ms.length || !capture.raf.some(r => r.submit.length) || capture.loss.some(Boolean)))
            throw Error('The browser did not capture the required timing boundaries.');
        if (!trace) {
            await storage(runId + '/control', capture); await storage('pending', runId);
            status.textContent = 'Control saved. Loading the traced sprint…'; navigate(runId); return;
        }
        const control = await storage(runId + '/control');
        if (!control || control.id !== runId) throw Error('Matching control missing.');
        const result = {version:1, id:runId, control, trace:capture};
        pair = result; save.hidden = false;
        await storage(runId + '/pair', result); await storage('latest',runId); show(result);
    }
    // Reuse the existing game-owned ring buffer and its ordinary single-mark serialization.
    Object.defineProperty(window,'outdoorCapture',{configurable:true, get:() => bridge, set:api => {
        bridge = api;
        const old = api.store;
        api.store = function (payload) {
            const result = old.call(this,payload);
            const game = JSON.parse(payload);
            game.browser = {visibility:document.visibilityState, visibility_events:visibility.slice(), marked_ms:anchor?.[0]};
            setTimeout(() => finish(game).catch(e => fail(String(e))),0);
            return result;
        };
        const oldButton = [...document.querySelectorAll('button')].find(el => el.textContent === 'Felt lag' && el !== felt);
        if (oldButton) oldButton.parentElement.hidden = true;
        if (oldButton) oldButton.parentElement.style.display = 'none';
    }});
    const visibility = [];
    document.addEventListener('visibilitychange',() => visibility.push([now(),document.visibilityState]));
    recover().catch(e => fail(String(e)));
})();
