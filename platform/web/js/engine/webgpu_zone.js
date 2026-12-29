/**
 * Verify a fully assembled zone before mounting it. The caller gives up the
 * buffer on dispatch and receives the verified bytes back on success. This
 * keeps the expensive Web Crypto snapshot off the render thread.
 */
const WebGPUZone = (function () {
	function workerMain() {
		self.onmessage = async function (event) {
			const data = event.data;
			try {
				const digest = await crypto.subtle.digest('SHA-256', data);
				self.postMessage([data, digest], [data.buffer, digest]);
			} catch (_) {
				self.postMessage(null);
			}
		};
	}

	async function verify(bytes, size, expected, signal) {
		if (!(bytes instanceof Uint8Array) || bytes.length !== size || !size || size > 256 * 1024 * 1024
				|| typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)
				|| !(bytes.buffer instanceof ArrayBuffer) || !globalThis.crypto?.subtle) {
			throw new Error('Invalid zone data or digest');
		}
		const canceled = new Error('Zone verification canceled');
		function accept(data, digest) {
			if (signal?.aborted) {
				throw canceled;
			}
			if (!(data instanceof Uint8Array) || data.length !== size || !(digest instanceof ArrayBuffer) || digest.byteLength !== 32
					|| Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('') !== expected) {
				throw new Error('Zone verification failed');
			}
			return data;
		}
		if (signal?.aborted) {
			throw canceled;
		}
		function inline() {
			// Never return a view the caller could mutate during the async digest.
			const copy = new Uint8Array(bytes);
			return crypto.subtle.digest('SHA-256', copy).then((digest) => accept(copy, digest));
		}
		if (size < 8 * 1024 * 1024 || bytes.byteOffset || size !== bytes.buffer.byteLength || typeof Worker === 'undefined') {
			return inline();
		}
		let url;
		let worker;
		try {
			url = URL.createObjectURL(new Blob(['(', workerMain.toString(), ')()'], { type: 'text/javascript' }));
			worker = new Worker(url);
		} catch (_) {
			return inline();
		} finally {
			if (url) {
				URL.revokeObjectURL(url);
			}
		}
		let timer;
		let cancel;
		try {
			return await new Promise(function (resolve, reject) {
				cancel = () => reject(canceled);
				signal?.addEventListener('abort', cancel, { once: true });
				timer = setTimeout(() => reject(new Error('Zone verification timed out')), 60000);
				worker.onerror = worker.onmessageerror = () => reject(new Error('Zone worker failed'));
				worker.onmessage = function (event) {
					try {
						const [data, digest] = event.data || [];
						resolve(accept(data, digest));
					} catch (error) {
						reject(error);
					}
				};
				try {
					worker.postMessage(bytes, [bytes.buffer]);
				} catch (error) {
					if (bytes.byteLength === size) {
						resolve(inline());
					} else {
						reject(error);
					}
				}
			});
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', cancel);
			worker.terminate();
		}
	}

	return { verify };
}());
