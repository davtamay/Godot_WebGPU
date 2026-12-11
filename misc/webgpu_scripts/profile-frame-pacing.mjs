// Diagnostic only: callback, canvas acquisition and submission CPU timing.
// This does not measure GPU execution or actual display presentation time.
export function installFramePacingProfile(options = {}) {
    if (window.__godotFramePacingProfile) return;
    const capacity = Math.min(20000, Math.max(100, options.capacity || 12000));
    const rows = [], tasks = [];
    let active = null, enabled = false, dropped = 0, serial = 0, generation = 0;
    const trackQueue = !!options.track_queue;
    let pending = 0, peakPending = 0, queueErrors = 0;
    const push = row => { if (rows.length < capacity) rows.push(row); else dropped++; };
    const request = window.requestAnimationFrame;
    window.requestAnimationFrame = function(callback) {
        if (typeof callback !== 'function') return request.call(this, callback);
        return request.call(this, function(timestamp) {
            if (!enabled) return callback.call(this, timestamp);
            const previous = active;
            const row = { kind: 'raf', id: serial++, name: callback.name, timestamp, start: performance.now(), acquire: [], submit: [], pending };
            active = row;
            try { return callback.call(this, timestamp); }
            finally {
                row.end = performance.now();
                if (row.acquire.length) {
                    if (trackQueue && row.queue) {
                        pending++;
                        peakPending = Math.max(peakPending, pending);
                        const observedGeneration = generation;
                        try {
                            row.queue.onSubmittedWorkDone().then(() => {
                                pending--;
                                if (enabled && observedGeneration === generation) push({ kind: 'done', frame: row.id, start: performance.now(), pending });
                            }, () => { pending--; if (observedGeneration === generation) queueErrors++; });
                        } catch {
                            // Diagnostic failure must not replace an engine exception
                            // or prevent the next animation callback from running.
                            pending--; queueErrors++;
                        }
                    }
                }
                delete row.queue;
                push(row); active = previous;
            }
        });
    };
    const acquire = GPUCanvasContext.prototype.getCurrentTexture;
    GPUCanvasContext.prototype.getCurrentTexture = function(...args) {
        const start = performance.now();
        try { return acquire.apply(this, args); }
        finally {
            if (enabled) {
                const row = { start, end: performance.now() };
                if (active) active.acquire.push(row); else push({ kind: 'acquire', ...row });
            }
        }
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function(...args) {
        const start = performance.now();
        try { return submit.apply(this, args); }
        finally {
            if (enabled) {
                const row = { start, end: performance.now() };
                if (active) { active.submit.push(row); active.queue = this; } else push({ kind: 'submit', ...row });
            }
        }
    };
    let observer;
    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
        observer = new PerformanceObserver(list => {
            if (!enabled) return;
            for (const entry of list.getEntries()) {
                if (tasks.length < capacity) tasks.push({ start: entry.startTime, duration: entry.duration });
            }
        });
        observer.observe({ type: 'longtask' });
    }
    window.__godotFramePacingProfile = {
        start() { generation++; observer?.takeRecords(); rows.length = 0; tasks.length = 0; dropped = 0; peakPending = pending; queueErrors = 0; enabled = true; },
        stop() { enabled = false; },
        report() { return { rows, tasks, dropped, capacity, trackQueue, peakPending, queueErrors, scope: 'Instrumented browser callback/API CPU timings and optional queue completion latency, not GPU execution or presentation' }; },
    };
}
