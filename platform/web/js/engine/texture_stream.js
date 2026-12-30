// Optional extension API. One manifest, one negotiated GPUDevice. A published
// view contains only complete levels, including every smaller mip.
const WebGPUTextureStream = (function () {
	const owners = new WeakMap();
	const maxFile = 32 * 1024 * 1024;
	const formats = new Map([
		['rgba8unorm', ''], ['bc3-rgba-unorm', 'bc'], ['bc7-rgba-unorm', 'bc'],
		['etc2-rgba8unorm', 'etc2'], ['astc-4x4-unorm', 'astc'],
	]);
	const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
	function check(ok) {
		if (!ok) throw new Error('Invalid or unavailable WebGPU texture stream');
	}

	function select(manifest, device) {
		const w = manifest['width'], h = manifest['height'], variants = manifest['variants'];
		const limit = Math.min(8192, device['limits']['maxTextureDimension2D']);
		check(manifest['version'] === 1 && [w, h].every(n => Number.isInteger(n) && n > 0 && n <= limit));
		check(Array.isArray(variants) && variants.length > 0 && variants.length <= formats.size);
		const count = 32 - Math.clz32(Math.max(w, h));
		check(count >= 2);
		let tail = 0;
		while ((Math.max(w, h) >> tail) > 128) tail++;
		const seen = new Set();
		let selected = null;
		for (const variant of variants) {
			const format = variant['format'], groups = variant['groups'], full = variant['full'], bytes = variant['bytes'];
			check(typeof format === 'string' && !seen.has(format) &&
				format.endsWith('-srgb') === variants[0]['format'].endsWith('-srgb'));
			seen.add(format);
			const family = formats.get(format.replace(/-srgb$/, ''));
			check(family !== undefined && Array.isArray(groups) && groups.length === tail + 1 && groups.every(digest));
			const block = family ? 4 : 1, stride = family ? 16 : 4;
			check(w % block === 0 && h % block === 0);
			const levels = [];
			let total = 0;
			for (let mip = 0; mip < count; mip++) {
				const cols = Math.ceil(Math.max(1, w >> mip) / block);
				const rows = Math.ceil(Math.max(1, h >> mip) / block);
				const length = cols * rows * stride;
				levels.push({ length, pitch: cols * stride, extent: [cols * block, rows * block, 1] });
				total += length;
			}
			check(digest(full) && Number.isSafeInteger(bytes) && bytes <= maxFile && bytes <= total + 67000 &&
				bytes >= total + 80 + count * 24 + 44);
			const disabled = location.search.includes(family === 'bc' ? 'nobc' : 'noetc');
			if (!family || (!disabled && device['features'].has('texture-compression-' + family))) {
				if (!selected || !selected.family) {
					selected = { format, family, levels, total, tail, groups, full, bytes, w, h };
				}
			}
		}
		check(selected);
		return selected;
	}

	function ownerForDevice(device) {
		let owner = owners.get(device);
		if (!owner) {
			owner = { bytes: 0, lost: false, live: new Set() };
			owners.set(device, owner);
			const lost = () => {
				owner.lost = true;
				for (const close of owner.live) close();
			};
			device['lost'].then(lost, lost);
		}
		return owner;
	}

	async function open(runtime, pin, options = {}) {
		const module = runtime();
		const device = module?.['preinitializedWebGPUDevice'];
		const cancel = new AbortController();
		const signal = options['signal'];
		let owner, texture, view, info;
		let base = 0, transfer = 0, requested = 0, allocation = 0, complete = false, busy = false;
		function destroy() {
			if (cancel.signal.aborted) return;
			cancel.abort();
			signal?.removeEventListener('abort', destroy);
			if (owner) {
				owner.live.delete(destroy);
				owner.bytes -= allocation;
				allocation = 0;
			}
			texture?.['destroy']();
			retired?.['destroy']();
			texture = view = retired = retained = null;
		}
		function live() {
			if (cancel.signal.aborted || signal?.aborted || runtime() !== module || module?.['preinitializedWebGPUDevice'] !== device || owner?.lost) {
				destroy();
				throw new DOMException('Texture stream canceled', 'AbortError');
			}
		}
		const budget = options['maxTransferBytes'] ?? (maxFile * 2 + 16384);
		async function verified(url, size, hash) {
			live();
			check(requested + size <= budget && digest(hash));
			requested += size;
			const response = await fetch(url, { signal: cancel.signal, redirect: 'error', mode: 'same-origin' });
			if (response.status !== 200 || !response.body) {
				await response.body?.cancel();
				check(false);
			}
			const reader = response.body.getReader();
			const bytes = new Uint8Array(size);
			let offset = 0;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					live();
					transfer += value.byteLength;
					check(offset + value.byteLength <= size);
					bytes.set(value, offset);
					offset += value.byteLength;
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
			check(offset === size);
			const result = await crypto.subtle.digest('SHA-256', bytes);
			live();
			check(Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('') === hash);
			return bytes;
		}
		const memory = options['maxTextureBytes'] ?? maxFile;
		let compact = false, retained, retired;
		let previewSize = 0;
		function roomFor(bytes) {
			check(allocation + bytes <= memory && owner.bytes + bytes <= maxFile * 2);
		}
		// Only the caller knows when all commands using the preview have been
		// submitted and all its bind groups have been replaced.
		function releasePreview() {
			if (!retired) return;
			retired['destroy']();
			retired = null;
			owner.bytes -= previewSize;
			allocation -= previewSize;
		}
		function writeLevels(target, bytes, offset, end, first, bias) {
			for (let mip = end - 1; mip >= first; --mip) {
				const level = info.levels[mip];
				device['queue']['writeTexture']({ 'texture': target, 'mipLevel': mip - bias },
					bytes.subarray(offset, offset + level.length), { 'bytesPerRow': level.pitch }, level.extent);
				offset += level.length;
			}
		}
		// Never leave a device-wide error scope open across an await.
		async function upload(bytes, first, offset) {
			live();
			const bias = compact && first === info.tail ? info.tail : 0;
			const fresh = !texture || !!retained;
			const reserve = fresh ? (bias ? previewSize : info.total) : 0;
			roomFor(reserve);
			allocation += reserve;
			owner.bytes += reserve;
			let target = fresh ? null : texture, next, scopes, failure, published = false;
			try {
				device['pushErrorScope']('out-of-memory');
				device['pushErrorScope']('validation');
				try {
					if (fresh) {
						target = device['createTexture']({
							'size': [Math.max(1, info.w >> bias), Math.max(1, info.h >> bias), 1],
							'format': info.format, 'mipLevelCount': info.levels.length - bias,
							'usage': GPUTextureUsage['TEXTURE_BINDING'] | GPUTextureUsage['COPY_DST'],
						});
					}
					// Reuse verified tail bytes once on promotion. No GPU readback
					// and no extra request, even if the next sidecar needs a retry.
					if (retained) writeLevels(target, retained, 0, info.levels.length, base, 0);
					writeLevels(target, bytes, offset, base, first, bias);
					next = target['createView']({ 'baseMipLevel': first - bias, 'mipLevelCount': info.levels.length - first });
				} catch (error) {
					failure = error;
				} finally {
					scopes = Promise.all([device['popErrorScope'](), device['popErrorScope']()]);
				}
				const [validation, memoryError] = await scopes;
				live();
				if (failure || validation || memoryError) throw failure || validation || memoryError;
				if (retained) retired = texture;
				retained = bias ? bytes : null;
				texture = target;
				view = next;
				base = first;
				published = true;
			} finally {
				if (fresh && !published) {
					target?.['destroy']();
					// Cancellation has already released all reservations.
					if (!cancel.signal.aborted) {
						owner.bytes -= reserve;
						allocation -= reserve;
					}
				}
			}
		}
		let url;
		async function refine(target = 0) {
			live();
			check(!busy && Number.isInteger(target) && target >= 0 && target < info.levels.length);
			busy = true;
			try {
				while (base > target) {
					if (retained) roomFor(info.total);
					const first = base === info.levels.length ? info.tail : base - 1;
					const length = info.levels.slice(first, base).reduce((n, level) => n + level.length, 0);
					const hash = info.groups[first];
					let bytes;
					try {
						bytes = await verified(new URL(hash + '.bin', url), length, hash);
					} catch (_) {
						live();
						// The packager requires a tightly packed reverse mip chain at
						// EOF. Reuse already published levels on a full-file retry.
						if (!texture) roomFor(info.total);
						const full = await verified(new URL(info.full + '.ktx2', url), info.bytes, info.full);
						const remaining = info.levels.slice(0, base).reduce((n, level) => n + level.length, 0);
						await upload(full, 0, full.length - remaining);
						complete = true;
						break;
					}
					await upload(bytes, first, 0);
				}
				return view;
			} finally {
				busy = false;
			}
		}
		try {
			live();
			check(device?.['lost'] && crypto.subtle && Number.isSafeInteger(budget) && budget > 0 && budget <= maxFile * 2 + 16384);
			check(pin && typeof pin['url'] === 'string' && Number.isInteger(pin['bytes']) && pin['bytes'] > 0 && pin['bytes'] <= 16384);
			url = new URL(pin['url'], location.href);
			check(url.origin === location.origin && /^https?:$/.test(url.protocol) && !url.username && !url.password);
			signal?.addEventListener('abort', destroy, { once: true });
			owner = ownerForDevice(device);
			check(owner.live.size < 16);
			owner.live.add(destroy);
			const manifest = await verified(url, pin['bytes'], pin['sha256']);
			live();
			info = select(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest)), device);
			check(Number.isSafeInteger(memory) && memory > 0);
			// A compressed preview must itself be a legal, block-aligned base.
			const aligned = n => Math.max(1, n >> info.tail) % 4 === 0;
			compact = options['compactPreview'] === true && info.tail > 0 &&
				(!info.family || (aligned(info.w) && aligned(info.h)));
			previewSize = info.levels.slice(info.tail).reduce((n, level) => n + level.length, 0);
			roomFor(compact ? previewSize : info.total);
			base = info.levels.length;
			await refine(info.tail);
			live();
			return {
				get 'view'() { live(); return view; },
				get 'baseLevel'() { return base; },
				'format': info.format,
				'refine': refine,
				'destroy': destroy,
				'releasePreview': releasePreview,
				'stats': () => ({ 'receivedBytes': transfer, 'textureBytes': allocation,
					'retainedBytes': retained?.byteLength || 0, 'fullFallback': complete }),
			};
		} catch (error) {
			live();
			destroy();
			if (typeof options['fallback'] === 'function') return options['fallback'](error);
			throw error;
		}
	}
	return { open };
}());
