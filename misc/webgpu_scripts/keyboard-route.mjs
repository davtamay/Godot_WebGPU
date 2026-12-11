// Reproducible benchmark input, scheduled on the device instead of over CDP.
// Synthetic DOM keyboard events exercise the engine's browser input handlers.
// Input timing and marks are recorded; this does not promise fixed physics ticks.
export function installKeyboardRoute() {
    if (globalThis.__godotKeyboardRoute) return;
    let active;
    const validate = route => {
        if (!Number.isFinite(route.duration_ms) || route.duration_ms < 0 || route.duration_ms > 300000 ||
            !Array.isArray(route.steps) || route.steps.length > 256 || !/^[A-Za-z0-9_-]{1,80}$/.test(route.mark_prefix)) {
            throw new TypeError('Invalid keyboard route');
        }
        let previous = -1;
        const down = new Set();
        for (const step of route.steps) {
            if (!Number.isFinite(step.at_ms) || step.at_ms < previous || step.at_ms < 0 || step.at_ms > route.duration_ms ||
                (step.mark !== undefined && !/^[A-Za-z0-9_-]{1,80}$/.test(step.mark))) throw new TypeError('Invalid route step');
            previous = step.at_ms;
            if (!step.action) continue;
            const a = step.action;
            if (!['keydown', 'keyup'].includes(a.type) || typeof a.key !== 'string' || a.key.length > 32 ||
                !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(a.code)) throw new TypeError('Invalid keyboard action');
            if (a.type === 'keydown') {
                if (down.has(a.code)) throw new Error('Key already held: ' + a.code);
                down.add(a.code);
            } else if (!down.delete(a.code)) throw new Error('Key not held: ' + a.code);
        }
    };
    globalThis.__godotKeyboardRoute = {
        cancel() { if (active) { active.cancelled = true; active.wake?.(); } },
        async run(route) {
            validate(route);
            if (active) throw new Error('Keyboard route already running');
            const canvas = document.querySelector('canvas');
            if (!canvas || document.hidden) throw new Error('Visible game canvas required');
            const state = active = { cancelled: false, held: new Map(), events: [], start: performance.now() };
            const dispatch = (a, cleanup = false, requested_at_ms) => {
                if (a.type === 'keydown') state.held.set(a.code, a.key); else state.held.delete(a.code);
                const modifier = name => state.held.has(name + 'Left') || state.held.has(name + 'Right');
                canvas.dispatchEvent(new KeyboardEvent(a.type, { key: a.key, code: a.code,
                    shiftKey: modifier('Shift'), ctrlKey: modifier('Control'), altKey: modifier('Alt'), metaKey: modifier('Meta'),
                    bubbles: true, cancelable: true, repeat: false }));
                state.events.push({ ...a, at_ms: performance.now() - state.start, requested_at_ms, cleanup });
            };
            const mark = name => {
                performance.mark(route.mark_prefix + '_' + name);
                state.events.push({ mark: name, at_ms: performance.now() - state.start });
            };
            const waitUntil = async target => {
                const delay = state.start + target - performance.now();
                if (delay > 0) await new Promise(resolve => {
                    const timer = setTimeout(() => { state.wake = undefined; resolve(); }, delay);
                    state.wake = () => { clearTimeout(timer); state.wake = undefined; resolve(); };
                });
                if (state.cancelled || document.hidden) throw new Error('Keyboard route interrupted');
            };
            const hidden = () => { if (document.hidden) this.cancel(); };
            document.addEventListener('visibilitychange', hidden);
            try {
                canvas.focus(); mark('begin');
                for (const step of route.steps) {
                    await waitUntil(step.at_ms);
                    if (step.action) dispatch(step.action, false, step.at_ms);
                    if (step.mark) mark(step.mark);
                }
                await waitUntil(route.duration_ms); mark('end');
                return { events: state.events, duration_ms: performance.now() - state.start,
                    scope: 'Synthetic DOM input scheduled on the device; actual event times recorded; not a fixed-physics-tick replay' };
            } finally {
                document.removeEventListener('visibilitychange', hidden);
                for (const [code, key] of [...state.held]) dispatch({ type: 'keyup', code, key }, true);
                active = undefined;
            }
        },
    };
}
