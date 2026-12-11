// Diagnostic only: callback, canvas acquisition and submission CPU timing.
// This does not measure GPU execution or actual display presentation time.
export function installFramePacingProfile(options = {}) {
    if (window.__godotFramePacingProfile) return;
    // An init script also runs on cleanup documents and non-WebGPU frames.
    // Do not partially wrap their scheduler before discovering missing APIs.
    if (!globalThis.GPUCanvasContext || !globalThis.GPUQueue) return;
    const capacity = Number.isFinite(options.capacity) ? Math.min(20000, Math.max(100, Math.floor(options.capacity))) : 12000;
    const prefixes = key => Array.isArray(options[key]) ? options[key].filter(p => typeof p === 'string' && p.length > 0 && p.length <= 80).slice(0, 8) : [];
    const markPrefixes = prefixes('mark_prefixes'), consolePrefixes = prefixes('console_prefixes');
    const rows = [], tasks = [], marks = [], inFlight = new Set();
    let active = null, enabled = false, completionsOpen = false, dropped = 0, serial = 0, generation = 0;
    let started = 0, ended = null, droppedTasks = 0, droppedMarks = 0, droppedApiEvents = 0, droppedQueueObservations = 0;
    const trackQueue = !!options.track_queue;
    let pending = 0, peakPending = 0, queueErrors = 0;
    const queueIds = new WeakMap();
    let nextQueueId = 0;
    const push = row => { if (rows.length < capacity) rows.push(row); else dropped++; };
    const appendApi = (list, row) => { if (list.length < 64) list.push(row); else droppedApiEvents++; };
    const mark = (name, text = '', at = performance.now()) => {
        if (!enabled || at < started) return;
        if (marks.length < capacity) marks.push({ name: String(name).slice(0, 80), start: at, text: String(text).slice(0, 2048) });
        else droppedMarks++;
    };
    const observeQueue = (queue, frame) => {
        // A hung device must not grow an unbounded promise set after row storage fills.
        if (inFlight.size >= capacity) { droppedQueueObservations++; return; }
        if (!queueIds.has(queue)) queueIds.set(queue, nextQueueId++);
        const queueId = queueIds.get(queue), observedGeneration = generation;
        const queryStart = performance.now();
        pending++; peakPending = Math.max(peakPending, pending);
        try {
            const completion = queue.onSubmittedWorkDone();
            const queryEnd = performance.now();
            const watched = Promise.resolve(completion).then(() => {
                if (observedGeneration !== generation) return;
                pending--;
                if (enabled || completionsOpen) push({ kind: 'done', frame, queue: queueId, queryStart, queryEnd, start: performance.now(), pending });
            }, () => {
                if (observedGeneration === generation) { pending--; queueErrors++; }
            }).finally(() => inFlight.delete(watched));
            inFlight.add(watched);
        } catch { pending--; queueErrors++; }
    };
    const request = window.requestAnimationFrame;
    window.requestAnimationFrame = function(callback) {
        if (typeof callback !== 'function') return request.call(this, callback);
        return request.call(this, function(timestamp) {
            if (!enabled) return callback.call(this, timestamp);
            const previous = active;
            const row = { kind: 'raf', id: serial++, name: callback.name, timestamp, start: performance.now(), acquire: [], submit: [], pending, queues: new Set() };
            active = row;
            try { return callback.call(this, timestamp); }
            finally {
                row.end = performance.now();
                // Completion notification includes all earlier work on each queue,
                // plus notification/scheduling latency; it is not a GPU timestamp.
                if (trackQueue) for (const queue of row.queues) observeQueue(queue, row.id);
                delete row.queues;
                push(row); active = previous;
            }
        });
    };
    const acquire = GPUCanvasContext.prototype.getCurrentTexture;
    GPUCanvasContext.prototype.getCurrentTexture = function(...args) {
        if (!enabled) return acquire.apply(this, args);
        const start = performance.now();
        try { return acquire.apply(this, args); }
        finally {
            if (enabled) {
                const row = { start, end: performance.now() };
                if (active) appendApi(active.acquire, row); else push({ kind: 'acquire', ...row });
            }
        }
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function(...args) {
        if (!enabled) return submit.apply(this, args);
        const start = performance.now();
        try { return submit.apply(this, args); }
        finally {
            if (enabled) {
                const row = { start, end: performance.now() };
                if (active) {
                    appendApi(active.submit, row);
                    if (active.queues.size < 64 || active.queues.has(this)) active.queues.add(this);
                    else droppedApiEvents++;
                } else push({ kind: 'submit', ...row });
            }
        }
    };
    let observer;
    const consume = entries => {
        if (!enabled) return;
        for (const entry of entries) {
            if (entry.startTime < started) continue;
            if (entry.entryType === 'mark') {
                if (markPrefixes.some(p => entry.name.startsWith(p))) mark(entry.name, '', entry.startTime);
            } else if (entry.entryType === 'longtask') {
                if (tasks.length < capacity) tasks.push({ start: entry.startTime, duration: entry.duration });
                else droppedTasks++;
            }
        }
    };
    const entryTypes = (globalThis.PerformanceObserver?.supportedEntryTypes || []).filter(t => t === 'longtask' || (t === 'mark' && markPrefixes.length));
    if (entryTypes.length) {
        observer = new PerformanceObserver(list => {
            consume(list.getEntries());
        });
        observer.observe({ entryTypes });
    }
    if (consolePrefixes.length) {
        const log = console.log;
        console.log = function(...args) {
            if (enabled && typeof args[0] === 'string') {
                const prefix = consolePrefixes.find(p => args[0].startsWith(p));
                if (prefix) mark(prefix.trim(), args.filter(a => typeof a === 'string').join(' '));
            }
            return log.apply(this, args);
        };
    }
    const end = capturePending => {
        if (enabled) { consume(observer?.takeRecords() || []); ended = performance.now(); }
        enabled = false; completionsOpen = capturePending;
    };
    window.__godotFramePacingProfile = {
        start() {
            generation++; observer?.takeRecords(); rows.length = tasks.length = marks.length = 0;
            inFlight.clear(); dropped = droppedTasks = droppedMarks = droppedApiEvents = droppedQueueObservations = 0;
            pending = peakPending = queueErrors = 0; started = performance.now(); ended = null;
            completionsOpen = false; enabled = true;
        },
        mark,
        stop() { end(false); },
        async finish(timeoutMs = 2000) {
            if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 10000) throw new TypeError('Invalid completion timeout');
            end(true);
            const observedGeneration = generation;
            let timer;
            try { await Promise.race([Promise.all([...inFlight]), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]); }
            finally { clearTimeout(timer); if (generation === observedGeneration) completionsOpen = false; }
            if (generation !== observedGeneration) throw new Error('Recording changed during completion drain');
            return this.report();
        },
        report() { return { version: 2, timeOrigin: performance.timeOrigin, started, ended,
            rows: rows.slice(), tasks: tasks.slice(), marks: marks.slice().sort((a, b) => a.start - b.start), dropped, droppedTasks, droppedMarks, droppedApiEvents, droppedQueueObservations,
            capacity, trackQueue, peakPending, pending, queueErrors,
            scope: 'Main-realm callback/API CPU timings and queue completion notification latency. Pending counts observations, not GPU queue depth. No GPU execution or physical presentation timing; worker realms are not captured.' }; },
    };
}
