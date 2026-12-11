// Pure analysis of optional browser instrumentation. Timing scopes stay separate.
export function summarizeFramePacing(trace) {
    const stats = values => {
        const a = values.filter(Number.isFinite).sort((x, y) => x - y);
        const at = p => a.length ? a[Math.ceil(p * a.length) - 1] : null;
        return { count: a.length, median_ms: at(.5), p95_ms: at(.95), max_ms: a.at(-1) ?? null };
    };
    const sum = rows => rows.reduce((n, r) => n + r.end - r.start, 0);
    const frames = trace.rows.filter(r => r.kind === 'raf' && r.acquire.length).sort((a, b) => a.start - b.start);
    const byId = new Map(frames.map(f => [f.id, f]));
    const completions = new Map();
    for (const row of trace.rows.filter(r => r.kind === 'done')) {
        if (!completions.has(row.frame)) completions.set(row.frame, []);
        completions.get(row.frame).push(row);
    }
    const intervals = frames.slice(1).map((frame, i) => ({
        frame: frame.id, previous_frame: frames[i].id, start: frame.start,
        interval_ms: frame.start - frames[i].start,
        previous_callback_cpu_ms: frames[i].end - frames[i].start,
        gap_after_previous_callback_ms: frame.start - frames[i].end,
        current_callback_cpu_ms: frame.end - frame.start,
    }));
    const marks = (trace.marks || []).slice().sort((a, b) => a.start - b.start);
    const windows = marks.filter(m => m.name.startsWith('INPUT_ROUTE_')).map((mark, i, selected) => {
        const end = selected[i + 1]?.start ?? trace.ended;
        const chosen = frames.filter(f => f.start >= mark.start && f.start < end);
        return { name: mark.name, start: mark.start, end, frames: chosen.length,
            callback_cpu: stats(chosen.map(f => f.end - f.start)),
            intervals: stats(intervals.filter(r => r.start >= mark.start && r.start < end &&
                byId.get(r.previous_frame)?.start >= mark.start).map(r => r.interval_ms)) };
    });
    return {
        scope: trace.scope,
        rendered_callbacks: frames.length,
        callback_cpu: stats(frames.map(f => f.end - f.start)),
        acquisition_cpu: stats(frames.map(f => sum(f.acquire))),
        submit_cpu: stats(frames.map(f => sum(f.submit))),
        rendered_callback_intervals: stats(intervals.map(r => r.interval_ms)),
        completion_notification_latency: stats(trace.rows.filter(r => r.kind === 'done').map(r => r.start - r.queryEnd)),
        completion_query_cpu: stats(trace.rows.filter(r => r.kind === 'done').map(r => r.queryEnd - r.queryStart)),
        callbacks_with_completion: frames.filter(f => completions.has(f.id)).length,
        long_intervals: intervals.filter(r => r.interval_ms > 50),
        movement_windows: windows,
        marker_count: marks.length,
        capture_integrity: {
            dropped: trace.dropped, dropped_tasks: trace.droppedTasks || 0,
            dropped_marks: trace.droppedMarks || 0, dropped_api_events: trace.droppedApiEvents || 0,
            dropped_queue_observations: trace.droppedQueueObservations || 0,
            pending_completions: trace.pending, queue_errors: trace.queueErrors,
            acquisitions_outside_raf: trace.rows.filter(r => r.kind === 'acquire').length,
            submissions_outside_raf: trace.rows.filter(r => r.kind === 'submit').length,
        },
        interpretation: 'Callback duration includes engine work plus instrumentation in that callback. Gaps between rendered callbacks can include other callbacks, timers, scheduling, waits or throttling. Completion latency includes earlier queued work and browser notification delay; it is not GPU execution duration.',
    };
}
