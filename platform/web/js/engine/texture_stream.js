// Optional extension API. One manifest, one negotiated GPUDevice. A published
// view contains only complete levels, including every smaller mip.
const WebGPUTextureStream = (function () {
	const owners = new WeakMap();
	const maxFile = 32 * 1024 * 1024;
	const formats = new Map([
		['rgba8unorm', ''], ['bc3-rgba-unorm', 'bc'], ['bc7-rgba-unorm', 'bc'],
		['etc2-rgb8unorm', 'etc2'], ['eac-rg11unorm', 'etc2'],
		['etc2-rgba8unorm', 'etc2'], ['astc-4x4-unorm', 'astc'],
	]);
	const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
	function check(ok) {
		if (!ok) throw new Error('Invalid or unavailable WebGPU texture stream');
	}

	function select(manifest, device, preferSmallest = false) {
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
			check(format !== 'eac-rg11unorm-srgb');
			const block = family ? 4 : 1;
			const stride = !family ? 4 : format.startsWith('etc2-rgb8') ? 8 : 16;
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
				if (!selected || !selected.family || (preferSmallest && family && total < selected.total)) {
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

	async function open(runtime, pin, options = {}, forMaterial = false) {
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
			if (forMaterial) return stageImage(bytes, first, offset);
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
		// ImageTexture uploads through Godot. Do not allocate an additional
		// browser texture. Each delivery is a complete native Image mip chain.
		let previousBytes = 0;
		const keepTail = forMaterial && options['residentTail'] === true;
		// Demote by one whole mip. Keep the Godot texture alive while the
		// consumer rebinds. No new fetch, decoder or GPU readback is needed.
		function evictMaterial() {
			live();
			if (!keepTail || busy || previousBytes || base >= info.tail) return false;
			const next = base + 1, size = imageBytes(next);
			if (allocation + size > memory || owner.bytes + size > maxFile * 2) return false;
			const data = base ? view['data'].slice(-size) : retained;
			check(data?.length === size);
			previousBytes = allocation;
			allocation += size;
			owner.bytes += size;
			retained = null;
			view = { 'width': info.w >> next, 'height': info.h >> next, 'data': data };
			base = next;
			return true;
		}
		function acceptMaterial() {
			live();
			owner.bytes -= previousBytes;
			allocation -= previousBytes;
			previousBytes = 0;
			if (base === 0) view = null;
		}
		function imageBytes(first) {
			return info.levels.slice(first).reduce((n, level) => n + level.length, 0);
		}
		function stageImage(bytes, first, offset) {
			const size = imageBytes(first);
			roomFor(size);
			const width = Math.max(1, info.w >> first), height = Math.max(1, info.h >> first);
			check(!info.family || (width % 4 === 0 && height % 4 === 0));
			const data = new Uint8Array(size);
			// KTX2 sidecars store smaller levels first. Image uses largest first.
			let end = size;
			if (view) {
				end -= view['data'].length;
				data.set(view['data'], end);
			}
			for (let mip = base - 1; mip >= first; --mip) {
				const length = info.levels[mip].length;
				end -= length;
				data.set(bytes.subarray(offset, offset + length), end);
				offset += length;
			}
			check(end === 0 && offset === bytes.length);
			// Retain only the first coarser chain when the largest level
			// would otherwise release all CPU bytes. Never retain a subarray
			// backed by the full image after handoff.
			if (keepTail && first === 0 && info.tail > 0) {
				retained = base === 1 ? view['data'] : data.slice(-imageBytes(1));
			}
			previousBytes = allocation;
			owner.bytes += size;
			allocation += size;
			view = { 'width': width, 'height': height, 'data': data };
			base = first;
		}
		let url;
		// Exact residency is opt-in. The current chain stays valid until every byte
		// of the replacement has been verified, uploaded and accepted. A second resize
		// must wait for the host to rebind and release the retired view.
		const paged = !forMaterial && options['exactResidency'] === true;
		const slice = options['uploadSliceBytes'] ?? 262144;
		// Optional refinement only. Initial preview and demand must stay live.
		const frameBudget = paged && options['frameBudget'];
		let deferrals = 0;
		let pages = 0, uploaded = 0, migrated = 0, peak = 0, largest = 0;
		async function checkedGPU(record) {
			live();
			device['pushErrorScope']('out-of-memory');
			device['pushErrorScope']('validation');
			let failure, scopes;
			try { record(); } catch (error) { failure = error; }
			finally { scopes = Promise.all([device['popErrorScope'](), device['popErrorScope']()]); }
			const [validation, memoryError] = await scopes;
			live();
			if (failure || validation || memoryError) throw failure || validation || memoryError;
		}
		async function nextSlice() {
			live();
			await new Promise((resolve, reject) => {
				const abort = () => reject(new DOMException('Texture stream canceled', 'AbortError'));
				cancel.signal.addEventListener('abort', abort, { once: true });
				const done = () => {
					cancel.signal.removeEventListener('abort', abort);
					resolve();
				};
				if (typeof requestAnimationFrame === 'function') requestAnimationFrame(done);
				else setTimeout(done, 16);
			});
			live();
		}
		async function resize(target) {
			check(!retired && target <= info.tail);
			const size = imageBytes(target);
			roomFor(size);
			const count = info.levels.length - target;
			const extent = [Math.max(1, info.w >> target), Math.max(1, info.h >> target), 1];
			check(!info.family || (!(extent[0] % 4) && !(extent[1] % 4)));
			check(Number.isSafeInteger(slice) && slice >= info.levels[target].pitch && slice <= maxFile);
			let next, replacement, published = false, used = 0, full = null;
			owner.bytes += size;
			allocation += size;
			peak = Math.max(peak, allocation);
			try {
				await checkedGPU(() => {
					replacement = device['createTexture']({
						'format': info.format, 'size': extent, 'mipLevelCount': count,
						'usage': GPUTextureUsage['TEXTURE_BINDING'] | GPUTextureUsage['COPY_DST'] | GPUTextureUsage['COPY_SRC']
					});
				});
				// Copy only levels present in both complete chains. Never read back.
				if (texture) {
					const common = Math.max(target, base);
					await checkedGPU(() => {
						const commands = device['createCommandEncoder']();
						for (let i = common; i < info.levels.length; i++) {
							commands['copyTextureToTexture'](
								{ 'texture': texture, 'mipLevel': i - base },
								{ 'texture': replacement, 'mipLevel': i - target }, info.levels[i].extent);
						}
						device['queue']['submit']([commands['finish']()]);
					});
					migrated += imageBytes(common);
				}
				for (let end = base; end > target;) {
					const first = end === info.levels.length ? info.tail : end - 1;
					const bytes = imageBytes(first) - imageBytes(end);
					let data;
					if (!full) {
						const hash = info.groups[first];
						try { data = await verified(new URL(hash + '.bin', url), bytes, hash); }
						catch (_) {
							live();
							full = await verified(new URL(info.full + '.ktx2', url), info.bytes, info.full);
							complete = true;
						}
					}
					// KTX2 payload is reverse mip order, tightly packed at EOF.
					if (full) {
						const start = full.length - info.total + imageBytes(end);
						data = full.subarray(start, start + bytes);
					}
					let offset = 0;
					for (let mip = end - 1; mip >= first; mip--) {
						const level = info.levels[mip], block = info.family ? 4 : 1;
						for (let row = 0; row < level.length / level.pitch;) {
							if (slice - used < level.pitch) {
								await nextSlice();
								used = 0;
							}
							if (!used && texture && frameBudget && typeof frameBudget.admit === 'function') {
								while (frameBudget.admit('asset', performance.now()) === false) {
									deferrals++;
									await nextSlice();
								}
							}
							const rows = Math.min(level.length / level.pitch - row, Math.floor((slice - used) / level.pitch));
							const n = rows * level.pitch;
							await checkedGPU(() => device['queue']['writeTexture'](
								{ 'texture': replacement, 'mipLevel': mip - target, 'origin': [0, row * block, 0] },
								data.subarray(offset, offset + n), { 'bytesPerRow': level.pitch },
								[level.extent[0], rows * block, 1]));
							used += n;
							largest = Math.max(largest, used);
							uploaded += n;
							pages++;
							row += rows;
							offset += n;
						}
					}
					check(offset === bytes);
					end = first;
				}
				await checkedGPU(() => {
					next = replacement['createView']({ 'baseMipLevel': 0, 'mipLevelCount': count });
				});
				live();
				if (texture) {
					retired = texture;
					previewSize = imageBytes(base);
				}
				texture = replacement;
				base = target;
				view = next;
				published = true;
				return view;
			} finally {
				if (!published) {
					replacement?.['destroy']();
					if (!cancel.signal.aborted) {
						allocation -= size;
						owner.bytes -= size;
					}
				}
			}
		}
		async function setResidency(target) {
			live();
			check(paged && !busy && Number.isInteger(target) && target >= 0 && target <= info.tail);
			if (target === base) return view;
			busy = true;
			try { return await resize(target); }
			finally { busy = false; }
		}

		async function refine(target = 0) {
			live();
			check(!busy && Number.isInteger(target) && target >= 0 && target < info.levels.length);
			busy = true;
			try {
				if (paged) return base > target ? await resize(target) : view;
				while (base > target) {
					if (!forMaterial && retained) roomFor(info.total);
					const first = base === info.levels.length ? info.tail : base - 1;
					const length = info.levels.slice(first, base).reduce((n, level) => n + level.length, 0);
					if (forMaterial) {
						check(!previousBytes);
						roomFor(imageBytes(first));
					}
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
			info = select(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest)), device, options['preferSmallest'] === true);
			check(Number.isSafeInteger(memory) && memory > 0);
			// A compressed preview must itself be a legal, block-aligned base.
			const aligned = n => Math.max(1, n >> info.tail) % 4 === 0;
			compact = (forMaterial || options['compactPreview'] === true) && info.tail > 0 &&
				(!info.family || (aligned(info.w) && aligned(info.h)));
			if (forMaterial && info.family) {
				for (let mip = 1; mip <= info.tail; ++mip) {
					check(Math.max(1, info.w >> mip) % 4 === 0 && Math.max(1, info.h >> mip) % 4 === 0);
				}
			}
			previewSize = imageBytes(info.tail);
			roomFor((compact || paged) ? previewSize : info.total);
			base = info.levels.length;
			await refine(info.tail);
			live();
			return {
				get 'view'() { live(); return view; },
				get 'baseLevel'() { return base; },
				'format': info.format,
				'refine': refine,
				'setResidency': paged ? setResidency : undefined,
				'destroy': destroy,
				'releasePreview': releasePreview,
				'acceptMaterial': forMaterial ? acceptMaterial : undefined,
				'evictMaterial': keepTail ? evictMaterial : undefined,
				'stats': () => ({ 'receivedBytes': transfer, 'textureBytes': allocation,
					'retainedBytes': retained?.byteLength || 0, 'fullFallback': complete,
					...(paged ? { 'peakBytes': peak, 'pageWrites': pages, 'uploadedBytes': uploaded, 'copiedBytes': migrated, 'maxSliceBytes': largest, ...(frameBudget ? { 'budgetWaits': deferrals } : {}) } : {}) }),
			};
		} catch (error) {
			live();
			destroy();
			if (typeof options['fallback'] === 'function') return options['fallback'](error);
			throw error;
		}
	}
	// A pollable lease for JavaScriptBridge. The game owns one material slot.
	// Its previous ImageTexture stays valid until the new one has been bound.
	function material(runtime, serializedPin, limit) {
		const cancel = new AbortController();
		let handle, waiting = true, valid = false;
		const ticket = {
			'status': 'loading',
			'level': -1,
			'close': close,
			'accept': () => {
				if (!valid || !live()) return false;
				handle['acceptMaterial']();
				ticket['data'] = null;
				ticket['tailBytes'] = handle['stats']()['retainedBytes'];
				ticket['status'] = 'bound';
				valid = false;
				return true;
			},
			'next': () => {
				if (!handle || valid || waiting || !live() || handle['baseLevel'] <= 0) return false;
				waiting = true;
				ticket['status'] = 'loading';
				handle['refine'](handle['baseLevel'] - 1).then(publish).catch(reject);
				return true;
			},
			'evict': () => {
				if (!handle || valid || waiting || !live() || !handle['evictMaterial']?.()) return false;
				publish();
				return true;
			},
			'alive': live,
		};
		function close() {
			cancel.abort();
			handle?.['destroy']();
			ticket['data'] = null;
			ticket['status'] = 'closed';
			valid = false;
		}
		function live() {
			if (cancel.signal.aborted) return false;
			try {
				if (handle) void handle['view'];
				return true;
			} catch (_) {
				close();
				return false;
			}
		}
		function reject() {
			if (!live()) return;
			ticket['status'] = 'failed';
			waiting = false;
		}
		function publish() {
			if (!live()) return;
			const image = handle['view'];
			ticket['width'] = image['width'];
			ticket['height'] = image['height'];
			ticket['format'] = handle['format'];
			ticket['data'] = image['data'];
			ticket['level'] = handle['baseLevel'];
			ticket['received'] = handle['stats']()['receivedBytes'];
			ticket['status'] = 'ready';
			waiting = false;
			valid = true;
		}
		try {
			const pin = JSON.parse(serializedPin);
			open(runtime, pin, { 'signal': cancel.signal, 'maxTextureBytes': limit, 'residentTail': pin['residentTail'] }, true).then(h => {
				handle = h;
				publish();
			}).catch(reject);
		} catch (_) {
			reject();
		}
		return ticket;
	}
	return { open, material };
}());
