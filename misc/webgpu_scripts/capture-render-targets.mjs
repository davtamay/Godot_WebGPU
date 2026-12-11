// Fidelity diagnostics only. Adds COPY_SRC to persistent single-sample HDR and
// depth16 targets, then hashes their exact bytes. Never use in timing A/B runs.
export function installRenderTargetCapture() {
    const live = new Map();
    const create = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function (descriptor) {
        const eligible = (descriptor.sampleCount || 1) === 1 &&
            ['depth16unorm', 'rgba16float'].includes(descriptor.format) &&
            !!(descriptor.usage & GPUTextureUsage.TEXTURE_BINDING);
        const texture = create.call(this, eligible ? { ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC } : descriptor);
        if (eligible && texture.width >= 256 && texture.height >= 256 && texture.depthOrArrayLayers === 1) live.set(texture, this);
        return texture;
    };
    const destroy = GPUTexture.prototype.destroy;
    GPUTexture.prototype.destroy = function () { live.delete(this); return destroy.call(this); };
    let pending = false;
    globalThis.__godotCaptureRenderTargets = async () => {
        if (pending) throw Error('Render target capture already pending');
        pending = true;
        const copies = [];
        try {
            // Encode all copies synchronously, before the engine can draw another
            // frame. Extra commands use separate encoders after native submission.
            for (const [texture, device] of live) {
                const bytesPerPixel = texture.format === 'depth16unorm' ? 2 : 8;
                const stride = Math.ceil(texture.width * bytesPerPixel / 256) * 256;
                const buffer = device.createBuffer({ size: stride * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                copies.push({ buffer, texture, stride, bytesPerPixel });
                const encoder = device.createCommandEncoder();
                encoder.copyTextureToBuffer({ texture, aspect: texture.format === 'depth16unorm' ? 'depth-only' : 'all' }, { buffer, bytesPerRow: stride }, [texture.width, texture.height]);
                device.queue.submit([encoder.finish()]);
            }
            const results = [];
            for (const { buffer, texture, stride, bytesPerPixel } of copies) {
                await buffer.mapAsync(GPUMapMode.READ);
                const mapped = new Uint8Array(buffer.getMappedRange());
                const pixels = new Uint8Array(texture.width * texture.height * bytesPerPixel);
                for (let y = 0; y < texture.height; y++) pixels.set(mapped.subarray(y * stride, y * stride + texture.width * bytesPerPixel), y * texture.width * bytesPerPixel);
                buffer.unmap();
                const digest = await crypto.subtle.digest('SHA-256', pixels);
                let nonzero = 0; for (const b of pixels) if (b) nonzero++;
                results.push({ format: texture.format, width: texture.width, height: texture.height,
                    bytes: pixels.length, nonzero, sha256: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') });
            }
            return results;
        } finally {
            for (const { buffer } of copies) buffer.destroy();
            pending = false;
        }
    };
}
