"""Losslessly share a bounded Zstd dictionary between exported WGSL stages.

The container structure, reflection, variants and decoded shader text are
unchanged. Flag 0x101 stores SHA-256(dictionary) followed by a Zstd frame.
Only templates advertising the native decoder may use this representation.
"""
import hashlib
import importlib.util
from pathlib import Path
import struct

CAPABILITY = b'GODOT_WEBGPU_SHADER_DICTIONARY_V1'
LARGE_CAPABILITY = b'GODOT_WEBGPU_SHADER_DICTIONARY_V2'
FLAGS = 0x101
DIRECTORY = '.godot/webgpu/dictionaries/'


def rewrite_cache(data, transform):
    """Walk every normal/native stage, retaining all other bytes verbatim."""
    def uint(blob, at):
        if at < 0 or at + 4 > len(blob):
            raise ValueError('Truncated shader cache')
        return struct.unpack_from('<I', blob, at)[0]

    if data[:4] != b'GDSC' or uint(data, 4) != 4:
        raise ValueError('Unsupported shader cache version')
    result, at = bytearray(data[:12]), 12
    for _ in range(uint(data, 8)):
        size = uint(data, at)
        at += 4
        if not size:
            result += bytes(4)
            continue
        blob = data[at:at + size]
        at += size
        if len(blob) != size or blob[:4] != b'GRSC' or [uint(blob, i) for i in (4, 8, 12)] != [2, 0x4c534757, 2]:
            raise ValueError('Unsupported WGSL container')
        if len(blob) < 84:
            raise ValueError('Truncated reflection')
        reflection = struct.unpack_from('<Q14I', blob, 20)
        offset = (84 + reflection[14] + 3) & ~3
        for _ in range(reflection[10]):
            offset += 4 + uint(blob, offset) * 28
        offset += reflection[2] * 16 + reflection[13] * 4
        if offset > len(blob):
            raise ValueError('Truncated reflection tables')
        container = bytearray(blob[:offset])
        for _ in range(uint(blob, 16)):
            if offset + 16 > len(blob):
                raise ValueError('Truncated stage header')
            stage, count, flags, decoded = struct.unpack_from('<4I', blob, offset)
            offset += 16
            payload = blob[offset:offset + count]
            if count == 0 or len(payload) != count or decoded == 0:
                raise ValueError('Invalid shader stage')
            code, new_flags = transform(payload, flags, decoded)
            container += struct.pack('<4I', stage, len(code), new_flags, decoded) + code
            container += bytes(-len(container) % 4)
            offset = (offset + count + 3) & ~3
            if offset + 12 > len(blob):
                raise ValueError('Truncated native stage header')
            decoded, flags, count = struct.unpack_from('<3I', blob, offset)
            offset += 12
            payload = blob[offset:offset + count]
            if len(payload) != count or bool(decoded) != bool(count):
                raise ValueError('Invalid native shader stage')
            code, new_flags = transform(payload, flags, decoded) if count else (payload, flags)
            container += struct.pack('<3I', decoded, new_flags, len(code)) + code
            offset += count
        if offset != len(blob):
            raise ValueError('Unexpected WGSL container tail')
        result += struct.pack('<I', len(container)) + container
    if at != len(data):
        raise ValueError('Unexpected shader cache tail')
    return bytes(result)


def optimize_entries(entries, max_dictionary_bytes=65536):
    import zstandard as zstd
    if max_dictionary_bytes not in (65536, 1048576):
        raise ValueError('Unsupported shader dictionary size limit')
    samples = []
    decoder = zstd.ZstdDecompressor()

    def decode(blob, flags, size):
        if flags not in (0, 1):
            raise ValueError('Expected an unoptimized native export')
        raw = decoder.decompress(blob, max_output_size=size) if flags else blob
        if len(raw) != size:
            raise ValueError('WGSL decoded size mismatch')
        return raw

    def collect(blob, flags, size):
        samples.append(decode(blob, flags, size))
        return blob, flags

    caches = {name: data for name, data in entries.items() if name.endswith('.webgpu.cache')}
    if any(data[:4] == b'GDSZ' for data in caches.values()):
        # The exporter already compressed each file as a whole, which is smaller
        # than a shared dictionary makes the single stages.
        return dict(entries), {'applied': False, 'reason': 'Shader files are compressed as a whole'}
    for data in caches.values():
        # Also assert the parser can round-trip this exact native representation.
        if rewrite_cache(data, collect) != data:
            raise ValueError('Noncanonical native shader cache')
    unique = list(dict.fromkeys(samples))
    if len(unique) < 8 or sum(map(len, unique)) < 131072:
        return dict(entries), {'applied': False, 'reason': 'Shader set too small'}
    dictionary = zstd.train_dictionary(min(max_dictionary_bytes, sum(map(len, unique)) // 8), unique)
    dictionary_bytes = dictionary.as_bytes()
    digest = hashlib.sha256(dictionary_bytes).digest()
    encoder = zstd.ZstdCompressor(level=15, dict_data=dictionary)
    verifier = zstd.ZstdDecompressor(dict_data=dictionary)
    encoded = {}
    stages = 0

    def compress(blob, flags, size):
        nonlocal stages
        raw = decode(blob, flags, size)
        if raw not in encoded:
            candidate = encoder.compress(raw)
            if verifier.decompress(candidate, max_output_size=size) != raw:
                raise ValueError('Shader identity verification failed')
            encoded[raw] = digest + candidate
        candidate = encoded[raw]
        if len(candidate) < len(blob):
            stages += 1
            return candidate, FLAGS
        return blob, flags

    transformed = {name: rewrite_cache(data, compress) for name, data in caches.items()}
    before = sum(map(len, caches.values()))
    after = sum(map(len, transformed.values())) + len(dictionary_bytes)
    if after >= before:
        return dict(entries), {'applied': False, 'reason': 'Dictionary would not save space'}
    # Independently decode the serialized result: compare metadata and every
    # WGSL byte, including native subgroup alternatives, against the original.
    def normalize(blob, flags, size):
        if flags == FLAGS:
            if blob[:32] != digest:
                raise ValueError('Dictionary reference mismatch')
            raw = verifier.decompress(blob[32:], max_output_size=size)
        else:
            raw = decode(blob, flags, size)
        if len(raw) != size:
            raise ValueError('Shader identity size mismatch')
        return raw, 0

    for name in caches:
        if rewrite_cache(caches[name], normalize) != rewrite_cache(transformed[name], normalize):
            raise ValueError('Decoded shader or reflection changed: ' + name)
    result = dict(entries)
    result.update(transformed)
    dictionary_path = DIRECTORY + digest.hex() + '.zdict'
    if dictionary_path in result:
        raise ValueError('Dictionary path already exists')
    result[dictionary_path] = dictionary_bytes
    return result, {'applied': True, 'shader_bytes_before': before, 'shader_bytes_after': after,
                    'stages': len(samples), 'dictionary_stages': stages, 'unique_stages': len(unique),
                    'dictionary_bytes': len(dictionary_bytes), 'dictionary_sha256': digest.hex(),
                    'decoded_shaders_and_reflection_preserved': True}


def transport_entries(entries, max_decoded_bytes=64 * 1024 * 1024):
    """Expose repeated WGSL to whole-response compression, within a RAM bound.

    Compressing each shader first hides most cross-variant repetition from
    Brotli. Flag zero is the existing native uncompressed representation. The
    decoded pack stays resident, so never select it without an explicit bound.
    """
    import zstandard as zstd
    decoder = zstd.ZstdDecompressor()
    total = 0

    def expand(blob, flags, size):
        nonlocal total
        if flags not in (0, 1):
            raise ValueError('Expected an unoptimized native export')
        total += size
        if total > max_decoded_bytes:
            raise OverflowError('Decoded shader budget exceeded')
        raw = decoder.decompress(blob, max_output_size=size) if flags else blob
        if len(raw) != size:
            raise ValueError('WGSL decoded size mismatch')
        return raw, 0

    result = dict(entries)
    try:
        for name, data in entries.items():
            if name.endswith('.webgpu.cache'):
                result[name] = rewrite_cache(data, expand)
    except OverflowError:
        return None
    if sum(map(len, result.values())) > max_decoded_bytes:
        return None
    return result


def optimize_export(directory, max_dictionary_bytes=65536):
    """Transform a staged final export before its browser validation."""
    import brotli
    import gzip
    import json
    import re
    module = importlib.util.spec_from_file_location('partition_content', Path(__file__).with_name('partition-content.py'))
    packs = importlib.util.module_from_spec(module)
    module.loader.exec_module(packs)
    target = directory / 'game.pck'
    original = target.read_bytes()
    original_entries = packs.read_pack(original)
    entries, report = optimize_entries(original_entries)
    has_brotli = target.with_name(target.name + '.br').exists()
    has_gzip = target.with_name(target.name + '.gz').exists()
    content = None
    selected_brotli = None
    dictionary_candidates = []
    if max_dictionary_bytes != 65536:
        large_entries, large_report = optimize_entries(original_entries, max_dictionary_bytes)
        # Compare the exact transport representation, including the dictionary.
        # Larger training budgets are not guaranteed to produce smaller packs.
        candidates = []
        for candidate_entries, candidate_report in [(entries, report), (large_entries, large_report)]:
            candidate_pack = packs.write_pack(candidate_entries, original)
            wire = brotli.compress(candidate_pack, quality=11, lgwin=24) if has_brotli else gzip.compress(candidate_pack) if has_gzip else candidate_pack
            candidates.append((candidate_pack, wire))
            dictionary_candidates.append({'dictionary_bytes': candidate_report.get('dictionary_bytes', 0),
                                          'decoded_bytes': len(candidate_pack), 'wire_bytes': len(wire)})
        selected = 0
        if dictionary_candidates[1]['wire_bytes'] < dictionary_candidates[0]['wire_bytes']:
            entries, report = large_entries, large_report
            selected = 1
        content, wire = candidates[selected]
        if has_brotli:
            selected_brotli = wire
        report['dictionary_candidates'] = dictionary_candidates
    if not report['applied']:
        return report
    if content is None:
        content = packs.write_pack(entries, original)
    report['strategy'] = 'shared-dictionary'
    # Only use this representation when the export explicitly ships Brotli.
    # The small native/dictionary representation remains the fallback for
    # hosts without transport compression and projects over the decoded cap.
    if has_brotli:
        expanded = transport_entries(original_entries)
        if expanded is not None:
            candidate = packs.write_pack(expanded, original)
            candidate_br = brotli.compress(candidate, quality=11, lgwin=24)
            dictionary_br = selected_brotli if selected_brotli is not None else brotli.compress(content, quality=11, lgwin=24)
            selected_brotli = dictionary_br
            report['transport_comparison'] = {
                'dictionary_decoded_bytes': len(content), 'dictionary_brotli_bytes': len(dictionary_br),
                'expanded_decoded_bytes': len(candidate), 'expanded_brotli_bytes': len(candidate_br),
                'decoded_pack_limit_bytes': 64 * 1024 * 1024,
            }
            if len(candidate) <= 64 * 1024 * 1024 and len(candidate_br) < len(dictionary_br) * .8:
                # Both candidates independently decode to exactly these stage
                # bytes and reflection tables; only their storage differs.
                entries, content = expanded, candidate
                selected_brotli = candidate_br
                report.update(strategy='transport-brotli', dictionary_stages=0,
                              dictionary_bytes=0, shader_bytes_after=sum(len(v) for k, v in entries.items() if k.endswith('.webgpu.cache')))
                report.pop('dictionary_sha256', None)
    if packs.read_pack(content) != entries:
        raise ValueError('Optimized PCK verification failed')
    target.write_bytes(content)
    for suffix, encode in (('.br', lambda data: brotli.compress(data, quality=11, lgwin=24)), ('.gz', gzip.compress)):
        compressed = target.with_name(target.name + suffix)
        if compressed.exists():
            report[suffix + '_bytes_before'] = compressed.stat().st_size
            encoded = selected_brotli if suffix == '.br' and selected_brotli is not None else encode(content)
            compressed.write_bytes(encoded)
            report[suffix + '_bytes_after'] = compressed.stat().st_size
    page = directory / 'game.html'
    text = page.read_text(encoding='utf-8')
    match = re.search(r'const GODOT_CONFIG = (.*);', text)
    if not match:
        raise ValueError('Unsupported export shell')
    config = json.loads(match[1])
    config['fileSizes']['game.pck'] = len(content)
    config.pop('mainPackStart', None)  # Written anew, in another order.
    config.pop('mainPackScene', None)
    page.write_text(text[:match.start(1)] + json.dumps(config, separators=(',', ':')) + text[match.end(1):], encoding='utf-8')
    for suffix in ('.br', '.gz'):
        page.with_name(page.name + suffix).unlink(missing_ok=True)
    return report
