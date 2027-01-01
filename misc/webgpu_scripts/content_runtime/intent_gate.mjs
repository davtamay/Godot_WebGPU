/**
 * Optional reusable admission for background preparation on a single host.
 * Maintain one authorized target through mount and staging. The host owns
 * cancellation of stale jobs and still handles every explicit demand.
 */
export function admitSceneIntent(state, epoch, target, confirmed, enabled, prepared) {
    if (state.epoch !== epoch) {
        state.epoch = epoch;
        state.next = 0;
    }
    if (!enabled || !confirmed || !Number.isSafeInteger(target) || target <= 0) {
        state.next = 0;
    } else if (state.next !== target) {
        state.next = prepared ? 0 : target;
    }
    return state.next;
}

/**
 * Recheck an optional transition during the opening of its anticipation animation.
 * The owner chooses the interruptible window in simulation seconds, retains the
 * normal deadline and revalidates the scene on entry. Never advance the clock.
 */
export function preparedDuringWindup(intent, epoch, time, isReady) {
    if (!intent || intent.epoch !== epoch || !Number.isSafeInteger(epoch) ||
        !Number.isSafeInteger(intent.target) || intent.target < 0 ||
        !Number.isFinite(time) || !Number.isFinite(intent.started) ||
        !Number.isFinite(intent.interruptible) || intent.interruptible <= 0 ||
        time <= intent.started || time - intent.started > intent.interruptible ||
        typeof isReady !== 'function') {
        return false;
    }
    return isReady(intent.target) === true;
}
