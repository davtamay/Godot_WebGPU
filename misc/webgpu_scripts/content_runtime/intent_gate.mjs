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
