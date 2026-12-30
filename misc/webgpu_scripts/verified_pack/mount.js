/* Consume a completed, private verified buffer only on synchronous mount demand.
 * The caller owns its generation/visibility checks and must mount before yielding.
 * On rejection restore the returned bytes, never a potentially detached view. */
(function (env) {
	'use strict';
	const verified = new WeakMap();
	env.GodotVerifiedMount = Object.freeze({
		// Call only after checking the entire digest on the final producer thread.
		seal(bytes, manifest, generation) {
			if (bytes instanceof Uint8Array && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength &&
					bytes.length >= 104 && bytes.length === manifest?.size && /^[0-9a-f]{64}$/.test(manifest.sha) &&
					Number.isSafeInteger(generation)) {
				verified.set(bytes, { generation, manifest, digest: manifest.sha });
			}
		},
		claim(engine, path, ticket, manifest, generation) {
			const proof = verified.get(ticket?.bytes);
			if (!proof || proof.generation !== generation || proof.manifest !== manifest || proof.digest !== manifest.sha ||
					ticket.exclusive !== true || ticket.bytes.length !== manifest.size || ticket.length !== manifest.size ||
					env.__godotXRSession || !/^\/tmp\/[A-Za-z0-9_-]+\.pck$/.test(path) ||
					typeof engine?.rtenv?.claimVerifiedPack !== 'function') return false;
			verified.delete(ticket.bytes);
			try {
				return engine.rtenv.claimVerifiedPack(path, ticket) === true;
			} catch (_) {
				return false;
			}
		},
	});
})(window);
