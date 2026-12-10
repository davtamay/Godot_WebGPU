// Opt-in CPU API timings. These calls enqueue GPU work; they do not measure GPU
// execution or displayed FPS. Keep this disabled for uninstrumented comparisons.
export function installStreamingProfile() {
    const report = window.__godotStreamingProfile = { calls: {}, slow: [], longtasks: [], scope: 'CPU API duration; GPU execution is asynchronous' };
    const hook = (type, name, bytes) => {
        if (!type?.prototype[name]) return;
        const original = type.prototype[name], key = type.name + '.' + name;
        const row = report.calls[key] = { count: 0, total_ms: 0, max_ms: 0, bytes: 0 };
        type.prototype[name] = function (...args) {
            const at = performance.now();
            try { return original.apply(this, args); }
            finally {
                const ms = performance.now() - at;
                const size = bytes ? bytes(args) : 0;
                row.count++; row.total_ms += ms; row.max_ms = Math.max(row.max_ms, ms); row.bytes += size;
                if (ms >= 1 && report.slow.length < 4000) report.slow.push({ key, at, ms, bytes: size });
            }
        };
    };
    hook(window.GPUQueue, 'writeBuffer', a => {
        const element = a[2]?.BYTES_PER_ELEMENT || 1;
        return a[4] === undefined ? (a[2]?.byteLength || 0) - (a[3] || 0) * element : a[4] * element;
    });
    hook(window.GPUQueue, 'writeTexture', a => a[1]?.byteLength || 0);
    hook(window.GPUQueue, 'submit');
    for (const name of ['createTexture', 'createBuffer', 'createShaderModule', 'createRenderPipeline', 'createComputePipeline', 'createRenderPipelineAsync', 'createComputePipelineAsync']) hook(window.GPUDevice, name);
    for (const name of ['copyBufferToTexture', 'copyBufferToBuffer', 'finish']) hook(window.GPUCommandEncoder, name);
    hook(window.GPUTexture, 'destroy');
    hook(window.GPUBuffer, 'destroy');
    new PerformanceObserver(list => {
        for (const event of list.getEntries()) {
            if (report.longtasks.length < 4000) report.longtasks.push({ at: event.startTime, ms: event.duration });
        }
    }).observe({ type: 'longtask', buffered: true });
}
