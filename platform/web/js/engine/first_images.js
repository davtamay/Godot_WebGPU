/**
 * Lets the browser unpack the WebP images of a game's pack.
 *
 * An engine without threads unpacks them one by one while the page stands
 * still. The browser has the same decoder, native and on its own threads, and
 * can start as soon as an image has arrived, long before the engine asks for
 * it. The engine takes the finished pixels (godot_js_first_image_take) and
 * unpacks whatever is not here itself, so nothing depends on this.
 *
 * Builds with threads do it in the engine (WebGPUFirstImages).
 */
const WebFirstImages = { // eslint-disable-line no-unused-vars
	// Unpacked pixels held for the engine, at most.
	MEMORY_LIMIT: 128 * 1024 * 1024,
	// Smaller ones cost more to hand over than to unpack.
	SMALLEST: 128,
	// The engine starts after this long even if the browser is still busy.
	WAIT_MS: 1000,
	HEADER: 52,

	memory: 0,
	unpacked: new Map(),
	pending: [],
	stats: { 'found': 0, 'unpacked': 0, 'taken': 0, 'failed': 0, 'first_ms': 0, 'last_ms': 0, 'waited_ms': 0 },

	enabled: function () {
		return typeof window !== 'undefined' && !window['crossOriginIsolated'] && typeof window['VideoFrame'] === 'function' && typeof createImageBitmap === 'function'
			&& window.location.search.indexOf('nofirstimages') < 0;
	},

	// The engine knows an image only by its bytes.
	key: function (bytes, at, length) {
		let hash = 0x811c9dc5;
		const step = Math.max(1, Math.floor(length / 509));
		for (let i = 0; i < length; i += step) {
			hash = Math.imul(hash ^ bytes[at + i], 0x01000193) >>> 0;
		}
		return `${length}:${hash}`;
	},

	// The browser multiplies colors by their alpha on the way, which loses some:
	// images with alpha are left to the engine.
	opaque: function (bytes, at) {
		if (bytes[at + 12] !== 0x56 || bytes[at + 13] !== 0x50 || bytes[at + 14] !== 0x38) { // "VP8"
			return false;
		}
		switch (bytes[at + 15]) {
		case 0x20: // "VP8 ", which has no alpha.
			return true;
		case 0x4c: // "VP8L"
			return (bytes[at + 24] & 0x10) === 0;
		case 0x58: // "VP8X"
			return (bytes[at + 20] & 0x10) === 0;
		default:
			return false;
		}
	},

	unpack: function (data, width, height) {
		const me = WebFirstImages;
		const key = me.key(data, 0, data.length);
		me.memory += width * height * 4;
		me.stats['found']++;
		me.stats['first_ms'] = me.stats['first_ms'] || performance.now();
		// By way of a bitmap: it is unpacked exactly as the engine would, where an
		// ImageDecoder keeps the video format inside and rounds the colors again.
		me.pending.push(createImageBitmap(new Blob([data], { 'type': 'image/webp' }), {
			'premultiplyAlpha': 'none',
			'colorSpaceConversion': 'none',
		}).then(function (bitmap) {
			if (bitmap.width !== width || bitmap.height !== height) {
				throw new Error('Not the size the pack recorded');
			}
			const frame = new window['VideoFrame'](bitmap, { 'timestamp': 0 });
			const pixels = new Uint8Array(width * height * 4);
			return frame['copyTo'](pixels, { 'format': 'RGBA' }).then(function () {
				frame['close']();
				bitmap.close();
				me.unpacked.set(key, pixels);
				me.stats['unpacked']++;
				me.stats['last_ms'] = performance.now();
			});
		}).catch(function (error) {
			me.stats['failed']++;
			me.stats['error'] = String(error);
		}));
	},

	// Follows a pack while it arrives. Returns a function to call with the
	// pack's buffer and how much of it is there.
	follow: function () {
		const me = WebFirstImages;
		let at = 0; // Everything before was looked at.
		return function (bytes, length) {
			const u32 = function (offset) {
				return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
			};
			while (at + me.HEADER <= length) {
				// Files in a pack start at multiples of 4 at least: "GST2", version 1.
				if (bytes[at] !== 0x47 || u32(at) !== 0x32545347 || u32(at + 4) !== 1 || u32(at + 36) !== 2) {
					at += 4;
					continue;
				}
				let width = bytes[at + 40] | (bytes[at + 41] << 8);
				let height = bytes[at + 42] | (bytes[at + 43] << 8);
				const count = u32(at + 44) + 1;
				let offset = at + me.HEADER;
				const images = [];
				let valid = width > 0 && height > 0 && count <= 16;
				for (let i = 0; valid && i < count; i++) {
					if (offset + 4 > length) {
						return; // Not all here yet.
					}
					const size = u32(offset);
					if (size < 12 || offset + 4 + size > bytes.length) {
						valid = false;
						break;
					}
					if (offset + 4 + size > length) {
						return;
					}
					if (u32(offset + 4) !== 0x46464952) { // "RIFF"
						valid = false;
						break;
					}
					if (Math.min(width, height) >= me.SMALLEST) {
						images.push([offset + 4, size, width, height]);
					}
					offset += 4 + size;
					width = Math.max(1, width >> 1);
					height = Math.max(1, height >> 1);
				}
				if (!valid) {
					at += 4;
					continue;
				}
				for (const image of images) {
					if (me.opaque(bytes, image[0]) && me.memory + image[2] * image[3] * 4 <= me.MEMORY_LIMIT) {
						me.unpack(bytes.slice(image[0], image[0] + image[1]), image[2], image[3]);
					}
				}
				at = (offset + 3) & ~3;
			}
		};
	},

	// Resolves when the images are there. While the engine starts nothing can
	// be handed over from the browser, so they have to be there before.
	ready: function () {
		const me = WebFirstImages;
		if (me.pending.length === 0) {
			return Promise.resolve();
		}
		const begin = performance.now();
		window['__godotFirstImages'] = {
			'take': function (heap, at, length, width, height, target) {
				const key = me.key(heap, at, length);
				const pixels = me.unpacked.get(key);
				if (!pixels || pixels.length !== width * height * 4) {
					return 0;
				}
				heap.set(pixels, target);
				me.unpacked.delete(key);
				me.stats['taken']++;
				return 1;
			},
			// What the first scene did not use.
			'finish': function () {
				me.unpacked.clear();
			},
			'stats': me.stats,
		};
		return Promise.race([
			Promise.all(me.pending),
			new Promise(function (resolve) {
				setTimeout(resolve, me.WAIT_MS);
			}),
		]).then(function () {
			me.stats['waited_ms'] = performance.now() - begin;
		});
	},
};
