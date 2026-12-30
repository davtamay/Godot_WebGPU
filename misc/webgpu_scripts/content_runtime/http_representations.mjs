// Optional Node preview/export adapter. Prepare at server startup. Never map URL paths to disk.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {brotliDecompressSync} from 'node:zlib';

function acceptsBrotli(header) {
    let any = 0, br, identity;
    for (const field of String(header || '').toLowerCase().split(',')) {
        const [name, ...params] = field.split(';').map(s => s.trim());
        if (!['*', 'br', 'identity'].includes(name)) continue;
        let q = 1;
        if (params.length) {
            if (params.length !== 1 || !/^q\s*=\s*(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(params[0])) return false;
            q = Number(params[0].split('=')[1]);
        }
        if (name === 'br') br = q;
        else if (name === 'identity') identity = q;
        else any = q;
    }
    const weight = br ?? any;
    return weight > 0 && weight >= (identity ?? 0);
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// source(name) returns the immutable identity buffer for an already authorized static URL.
export function representations(folder, source) {
    const files = new Map();
    const manifest = JSON.parse(readFileSync(join(folder, 'representations.json'), 'utf8'));
    for (const [name, m] of Object.entries(manifest)) {
        if (!/^[0-9a-f]{64}$/.test(m.br) || !Number.isSafeInteger(m.encoded) || m.encoded <= 0 ||
            m.encoded >= m.size || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
            throw new Error('Invalid representation manifest');
        }
        const original = source(name);
        if (!Buffer.isBuffer(original) || original.length !== m.size || sha(original) !== m.sha256) {
            throw new Error('Representation source mismatch: ' + name);
        }
        const bytes = readFileSync(join(folder, m.br + '.br'));
        if (bytes.length !== m.encoded || sha(bytes) !== m.br ||
            !brotliDecompressSync(bytes, {maxOutputLength: m.size}).equals(original)) {
            throw new Error('Invalid representation: ' + name);
        }
        files.set(name, bytes);
    }
    return function select(name, req, h) {
        const bytes = files.get(name);
        if (!bytes || !['GET', 'HEAD'].includes(req.method)) return null;
        const names = new Map(Object.keys(h).map(key => [key.toLowerCase(), key]));
        if (['content-encoding','transfer-encoding','content-range','etag','content-digest',
             'digest','content-md5'].some(k => names.has(k)) ||
            /\bno-transform\b/i.test(String(h[names.get('cache-control')] || ''))) return null;
        const vary = names.get('vary') || 'Vary';
        if (!/(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/i.test(h[vary] || '')) {
            h[vary] = h[vary] ? h[vary] + ', Accept-Encoding' : 'Accept-Encoding';
        }
        if ('range' in req.headers || 'if-range' in req.headers ||
            !acceptsBrotli(req.headers['accept-encoding'])) return null;
        h['Content-Encoding'] = 'br';
        h[names.get('content-length') || 'Content-Length'] = bytes.length;
        return bytes;
    };
}
