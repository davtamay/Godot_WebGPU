// Install in the closure owning the verified batch and its retained return.
// The probe has no scheduling, ownership or cancellation effects.
export function preparedGroup(name, expected, batch, resident, valid, bounded, stats) {
    if (!bounded || !Number.isSafeInteger(expected) || expected <= 0 ||
        !stats || stats.active !== 0 || stats.fail !== 0 || typeof name !== 'string') return false;
    for (const slot of [batch, resident]) {
        if (slot && slot.name === name && slot.ready === true && typeof slot.hit === 'function' &&
            slot.rows === expected && slot.issued === expected && valid(slot)) return true;
    }
    return false;
}
