/**
 * Background download for a first visit.
 *
 * The large files of an export (the engine, the main pack, the pipeline pack)
 * are handed to the browser's Background Fetch, so the download continues
 * while the tab is hidden, frozen or closed, with the browser's own progress
 * notification. The export's service worker answers the loader's requests
 * from that download and stores the files when it completes, even after the
 * tab has closed. Only a page may start a Background Fetch, so the service
 * worker is registered first and given control of the page.
 *
 * Nothing changes when the export does not enable it (``backgroundDownload``),
 * in an embedded frame, on browsers without Background Fetch or service workers, with
 * ``?nobgfetch`` on the page URL, or when every file is stored already.
 */
const GodotBackgroundDownload = (function () { // eslint-disable-line no-unused-vars
	// Longest wait for a newly registered service worker to control the page.
	const CONTROL_TIMEOUT_MS = 3000;
	// Longest wait for the worker to name the files still missing.
	const PLAN_TIMEOUT_MS = 3000;
	// A download with no byte after this long is cancelled (the worker may say
	// otherwise); one that has started is never cancelled.
	const START_TIMEOUT_MS = 60000;
	// Longest wait for the worker to store a completed download.
	const STORE_TIMEOUT_MS = 15000;
	// Downloads in all: a browser can report a download complete when the
	// connection dropped partway, and a later round fetches those files again.
	const ROUNDS = 5;

	function log(event, data) {
		console.log('ENGINE_CONTENT', JSON.stringify(Object.assign({ 'event': event }, data || {}))); // eslint-disable-line no-console
	}

	function available(config) {
		// Chromium starts a Background Fetch from anything but the top-level
		// page paused until the user allows it (Android asks), so a game
		// embedded in another page downloads the ordinary way.
		return window.top === window && !!config.backgroundDownload && !!config.serviceWorker && 'serviceWorker' in navigator
			&& 'BackgroundFetchManager' in window && !new URLSearchParams(window.location.search).has('nobgfetch');
	}

	// Registers the export's worker and resolves to whether it controls the page.
	function claimWorker(url) {
		const container = navigator.serviceWorker;
		const expected = new URL(url, window.location.href).href;
		const controlled = function () {
			return !!container.controller && container.controller.scriptURL === expected;
		};
		if (controlled()) {
			return Promise.resolve(true);
		}
		let onChange = null;
		const claimed = container.register(url).then(function (registration) {
			if (controlled()) {
				return true;
			}
			return new Promise(function (resolve) {
				onChange = function () {
					if (controlled()) {
						resolve(true);
					}
				};
				container.addEventListener('controllerchange', onChange);
				// A first install activates at once and takes control on
				// request; an update keeps waiting, so this resolves only on
				// a first visit or when the active worker is already this one.
				const active = registration.active;
				if (active) {
					active.postMessage('claim');
				} else {
					const pending = registration.installing || registration.waiting;
					if (pending) {
						pending.addEventListener('statechange', function () {
							if (registration.active) {
								registration.active.postMessage('claim');
							}
						});
					}
				}
			});
		});
		const timeout = new Promise(function (resolve) {
			setTimeout(function () {
				resolve(false);
			}, CONTROL_TIMEOUT_MS);
		});
		return Promise.race([claimed, timeout]).then(function (result) {
			if (onChange) {
				container.removeEventListener('controllerchange', onChange);
			}
			return result;
		}, function (error) {
			log('worker_unavailable', { 'error': String(error) });
			return false;
		});
	}

	// The files still missing, as {id, title, icon, files: [{url, bytes, wire}]}.
	function askPlan(controller) {
		return new Promise(function (resolve, reject) {
			const channel = new MessageChannel();
			const timer = setTimeout(function () {
				reject(new Error('No answer from the service worker'));
			}, PLAN_TIMEOUT_MS);
			channel.port1.onmessage = function (event) {
				clearTimeout(timer);
				resolve(event.data);
			};
			controller.postMessage({ 'type': 'godot-background-plan' }, [channel.port2]);
		});
	}

	// Starts (or rejoins, after a reload) the download of the missing files.
	// Each round has its own id: a later round fetches what an earlier one
	// delivered incomplete.
	function begin(controller, round) {
		return askPlan(controller).then(function (plan) {
			const files = plan && plan['files'];
			if (!files || !files.length) {
				return null;
			}
			const id = plan['id'] + (round > 0 ? '-' + round : '');
			return navigator.serviceWorker.ready.then(function (registration) {
				const manager = registration['backgroundFetch'];
				return manager['get'](id).then(function (existing) {
					if (existing) {
						return existing;
					}
					const options = { 'title': plan['title'] || document.title || 'Downloading game' };
					if (plan['icon']) {
						options['icons'] = [{ 'src': new URL(plan['icon'], controller.scriptURL).href }];
					}
					return manager['fetch'](id, files.map(function (file) {
						return file['url'];
					}), options);
				});
			}).then(function (download) {
				const sum = function (key) {
					return files.reduce(function (total, file) {
						return total + (file[key] || 0);
					}, 0);
				};
				log('background_download', { 'id': id, 'files': files.length, 'wire_bytes': sum('wire') });
				return { download: download, wire: sum('wire'), bytes: sum('bytes'), startMs: plan['startMs'] || START_TIMEOUT_MS };
			});
		});
	}

	// The download's share of the loading bar, from the browser's byte count
	// against the on-the-wire sizes the export recorded. Before the loader
	// starts, the bar's total is the files' size; afterwards the loader's own
	// count takes over as it reads the stored files. ``p_share`` is the part
	// of the bar a download fills (a WebGPU build prepares its graphics after).
	function reportProgress(config, background, share) {
		const pageProgress = config.onProgress;
		if (typeof pageProgress !== 'function' || !(background.wire > 0)) {
			return;
		}
		let fraction = 0;
		let last = [0, Math.ceil(background.bytes / share)];
		const report = function () {
			pageProgress(Math.max(last[0], Math.floor(fraction * share * last[1])), last[1]);
		};
		config.onProgress = function (current, total) {
			last = [current, total > 0 ? total : last[1]];
			report();
		};
		background.download.addEventListener('progress', function () {
			fraction = Math.min(1, background.download['downloaded'] / background.wire);
			report();
		});
		report();
	}

	// Resolves to whether the browser finished the download and the worker
	// stored every file; false when it failed or never started. Never rejects.
	// While bytes keep arriving there is no time limit: the browser pauses the
	// download when the connection drops and resumes it, so a slow or broken
	// connection ends in a completed download rather than a failed game.
	function untilStored(controller, background) {
		const download = background.download;
		// The worker says when it has stored a finished download (listening
		// from the start, so the message cannot arrive unheard).
		let storedMessage = null;
		const stored = new Promise(function (resolve) {
			storedMessage = function (event) {
				if (event.data && event.data['type'] === 'godot-background-stored' && event.data['id'] === download['id']) {
					resolve();
				}
			};
			navigator.serviceWorker.addEventListener('message', storedMessage);
		});
		const settled = new Promise(function (resolve) {
			const check = function () {
				if (download['result']) {
					resolve(download['result']);
				}
			};
			download.addEventListener('progress', check);
			check();
			// A download that never receives a byte (a browser that offers the
			// API but does not download) is cancelled; nothing else is.
			setTimeout(function () {
				if (!download['result'] && !download['downloaded']) {
					log('background_download_stalled', {});
					download['abort']().catch(function () {}).then(function () {
						resolve('stalled');
					});
				}
			}, background.startMs);
		});
		return settled.then(function (result) {
			log('background_download_' + result, {});
			if (result !== 'success') {
				return false;
			}
			const timeout = new Promise(function (resolve) {
				setTimeout(resolve, STORE_TIMEOUT_MS);
			});
			return Promise.race([stored, timeout]).then(function () {
				// Only files that arrived complete were stored.
				return askPlan(controller).then(function (plan) {
					return !plan['files'].length;
				}, function () {
					return false;
				});
			});
		}).then(function (result) {
			navigator.serviceWorker.removeEventListener('message', storedMessage);
			return result;
		});
	}

	const pending = new WeakMap();

	return {
		/**
		 * Called by the engine before it requests any file. Resolves once the
		 * files are stored, or when they must be downloaded the ordinary way;
		 * never rejects.
		 * @param {?} config The engine configuration (its onProgress may be wrapped).
		 * @param {number} share The part of the loading bar the download fills.
		 * @return {!Promise}
		 */
		prepare: function (config, share) {
			if (!available(config)) {
				return Promise.resolve();
			}
			if (!pending.has(config)) {
				pending.set(config, claimWorker(config.serviceWorker).then(function (controlled) {
					log('startup_cache', { 'controlled': controlled });
					if (!controlled) {
						return null;
					}
					const controller = navigator.serviceWorker.controller;
					const round = function (index) {
						return begin(controller, index).then(function (background) {
							if (!background) {
								return null;
							}
							if (index === 0) {
								reportProgress(config, background, share);
							}
							return untilStored(controller, background).then(function (stored) {
								// Files still missing after a finished download are fetched
								// again; a failed or stalled download ends the background path.
								return !stored && index + 1 < ROUNDS && background.download['result'] === 'success' ? round(index + 1) : null;
							});
						});
					};
					return round(0);
				}).catch(function (error) {
					log('background_download_unavailable', { 'error': String(error) });
				}));
			}
			return pending.get(config);
		},

		/**
		 * Called once the game has started: the worker stores any small file it
		 * did not see (the page itself loaded before the worker took control),
		 * so the next visit can start offline.
		 * @param {?} config The engine configuration.
		 */
		finish: function (config) {
			if (available(config) && navigator.serviceWorker.controller) {
				navigator.serviceWorker.controller.postMessage({ 'type': 'godot-cache-missing' });
			}
		},
	};
}());
