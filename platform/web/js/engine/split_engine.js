/**
 * Starts a game with the part of the engine it needs (the "fast_start/enabled"
 * export option).
 *
 * The export cuts the finished engine in two by which functions a recorded run
 * used. The first part starts the engine; a worker fetches and compiles the rest
 * meanwhile, and the engine loads the project once it has joined. Nothing is left
 * out, and changing the game does not outdate its recording. Should starting need
 * something from the rest (another kind of device), the call traps, and the page
 * starts over once with the whole engine.
 *
 * Recording: export with the option on, open the export with ?recordengine, go
 * through what a player does first, press the button, and put the file it
 * downloads into the project folder. Files of several devices add up: any file
 * named web_engine*.recording counts.
 */
const WebSplitEngine = { // eslint-disable-line no-unused-vars
	SESSION_KEY: 'godot-whole-engine',

	WORKER: `onmessage = async function (event) {
		try {
			let response = await fetch(event.data.url);
			if (!response.ok) {
				throw new Error('HTTP ' + response.status);
			}
			let body = response.body;
			if (event.data.gzip && !response.headers.get('content-encoding')) {
				body = body.pipeThrough(new DecompressionStream('gzip'));
			}
			response = new Response(body, { headers: { 'Content-Type': 'application/wasm' } });
			postMessage({ code: await WebAssembly.compileStreaming(response) });
		} catch (error) {
			postMessage({ error: String(error) });
		}
		close();
	};`,

	/** @type {?WebAssembly.Instance} */
	first: null,
	code: null,
	joined: null,
	hasJoined: false,
	whole: false,

	isRecording: function () {
		return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('recordengine');
	},

	// Whether to wait for all of the engine before it starts.
	wantsWhole: function () {
		try {
			return window.sessionStorage.getItem(WebSplitEngine.SESSION_KEY) !== null;
		} catch (e) {
			return false;
		}
	},

	// Fetches and compiles the rest away from the page's own thread, which is
	// busy starting the engine.
	prepare: function (config) {
		const me = WebSplitEngine;
		if (me.code) {
			return me.code;
		}
		const gzip = config.compression === 'gzip' && typeof DecompressionStream !== 'undefined';
		const url = new URL(config.engineRest + (gzip ? '.gz' : ''), window.location.href).href;
		me.code = new Promise(function (resolve, reject) {
			const source = URL.createObjectURL(new Blob([me.WORKER], { 'type': 'text/javascript' }));
			const worker = new Worker(source);
			worker.onmessage = function (event) {
				URL.revokeObjectURL(source);
				if (event.data['code']) {
					resolve(event.data['code']);
				} else {
					reject(new Error(event.data['error']));
				}
			};
			// The page's security policy may not allow this worker.
			worker.onerror = function () {
				reject(new Error('No worker'));
			};
			worker.postMessage({ 'url': url, 'gzip': gzip });
		}).catch(function () {
			return fetch(url).then(function (response) {
				if (!response.ok) {
					throw new Error(`Failed loading file '${config.engineRest}' (HTTP ${response.status})`);
				}
				const packed = gzip && !response.headers.get('content-encoding');
				return new Response(packed ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body).arrayBuffer();
			}).then(function (bytes) {
				return WebAssembly.compile(bytes);
			});
		});
		return me.code;
	},

	// Tries until it worked: the engine is not complete without it.
	join: function (config) {
		const me = WebSplitEngine;
		me.joined = me.joined || me.prepare(config).then(function (code) {
			return WebAssembly.instantiate(code, { 'primary': me.first['exports'] });
		}).then(function () {
			me.hasJoined = true;
			WebGPUStartup['mark']('engine_rest_joined');
		}).catch(function (error) {
			console.warn(`${error} Trying again.`); // eslint-disable-line no-console
			me.code = null;
			me.joined = null;
			return new Promise(function (resolve) {
				setTimeout(resolve, 3000);
			}).then(function () {
				return me.join(config);
			});
		});
		return me.joined;
	},

	// Called with the engine's instance before anything runs in it.
	instantiated: function (config, instance) {
		const me = WebSplitEngine;
		if (me.isRecording()) {
			me.offerRecording(instance);
			return Promise.resolve();
		}
		if (!config.engineRest) {
			return Promise.resolve();
		}
		me.first = instance;
		me.whole = me.wantsWhole();
		window.addEventListener('error', function (event) {
			me.missed(event['error']);
		});
		return me.whole ? me.join(config) : Promise.resolve();
	},

	// Whether the error came from a call into the part that is not there yet; the
	// page starts over then.
	missed: function (error) {
		const me = WebSplitEngine;
		if (!me.first || me.whole || me.hasJoined || !(error instanceof WebAssembly.RuntimeError)) {
			return false;
		}
		try {
			window.sessionStorage.setItem(me.SESSION_KEY, '1');
		} catch (e) {
			return false; // It would start over forever.
		}
		console.warn(`The game needed a part of the engine that its recording misses, and starts over with all of it. To record it again, on this device too, move the web_engine*.recording files out of the project, export, and open the export with ?recordengine. ${error['stack']}`); // eslint-disable-line no-console
		window.location.reload();
		return true;
	},

	// The recorder's export writes into the engine's memory: borrow some.
	recording: function (instance) {
		const exported = instance['exports'];
		const memory = Object.values(exported).find(function (value) {
			return value instanceof WebAssembly.Memory;
		});
		const at = 1024;
		const size = exported['__write_profile'](0, 0);
		const bytes = new Uint8Array(memory['buffer'], at, size);
		const before = bytes.slice();
		exported['__write_profile'](at, size);
		const result = bytes.slice();
		bytes.set(before);
		return result;
	},

	offerRecording: function (instance) {
		const me = WebSplitEngine;
		if (!instance['exports']['__write_profile']) {
			console.warn('This engine records nothing: export with "Fast Start" on.'); // eslint-disable-line no-console
			return;
		}
		window['__godotEngineRecording'] = function () {
			return me.recording(instance);
		};
		const button = document.createElement('button');
		button.textContent = 'Save engine recording';
		button.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:1000;padding:12px;font:16px sans-serif';
		button.onclick = function () {
			const link = document.createElement('a');
			link['href'] = URL.createObjectURL(new Blob([me.recording(instance)]));
			link['download'] = `web_engine_${/Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : 'desktop'}.recording`;
			link.click();
		};
		document.body.appendChild(button);
	},
};
