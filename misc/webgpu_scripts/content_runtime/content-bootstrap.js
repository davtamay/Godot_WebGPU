/* Engine-owned startup ordering for partitioned PWA exports. */
'use strict';
async function prepareGodotContentWorker(workerURL, timeoutMs = 3000) {
	if (!workerURL || !('serviceWorker' in navigator)) return false;
	const expected = new URL(workerURL, location.href).href;
	let timer, changed, finished = false;
	const controlled = () => navigator.serviceWorker.controller?.scriptURL === expected;
	try {
		return await Promise.race([
			(async () => {
				const registration = await navigator.serviceWorker.register(workerURL);
				if (finished) return false;
				if (controlled()) return true;
				return new Promise(resolve => {
					changed = () => { if (controlled()) resolve(true); };
					navigator.serviceWorker.addEventListener('controllerchange', changed);
					registration.active?.postMessage('claim');
					changed();
				});
			})(),
			new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
		]);
	} catch (error) {
		console.log('ENGINE_CONTENT', JSON.stringify({event:'worker_unavailable',error:String(error)}));
		return false;
	} finally {
		finished = true;
		clearTimeout(timer);
		if (changed) navigator.serviceWorker.removeEventListener('controllerchange', changed);
	}
}

function installGodotContentBootstrap(engine, config, store) {
	const original = engine.startGame.bind(engine);
	engine.startGame = async (...args) => {
		const controlled = await prepareGodotContentWorker(config.serviceWorker);
		console.log('ENGINE_CONTENT', JSON.stringify({event:'startup_cache',controlled}));
		// An explicit export-time wire budget may overlap a small dependency
		// set with core download/compilation. It never gates startup or mounts
		// live resources, and the later residency requests join these transfers.
		store.prefetchStartup?.();
		let failed;
		const failure = new Promise((_,reject) => { failed = reject; });
		const onMessage = event => {
			if (event.source !== navigator.serviceWorker.controller || event.data?.type !== 'godot-content-startup-error') return;
			failed(new Error('A startup script could not download. Check your connection and reload to retry. ' + event.data.error));
		};
		if (controlled) navigator.serviceWorker.addEventListener('message',onMessage);
		let result;
		try { result = await Promise.race([original(...args),failure]); }
		finally { if (controlled) navigator.serviceWorker.removeEventListener('message',onMessage); }
		// Core downloads finish first. Optional packs then warm the disk cache
		// while the menu/graphics preparation runs, without mounting live scenes.
		store.prefetchPlan();
		if (controlled) navigator.serviceWorker.controller.postMessage('shell');
		return result;
	};
}
