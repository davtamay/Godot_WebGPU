"""Carry reviewed offline fragment rewrites through a new recording of the same world."""
import copy
import hashlib
import json


def digest(b):
    return hashlib.sha256(b).hexdigest()


def _key(base, row, trim, stage):
    """Resolve all local indices before matching, including ordered resource layouts."""
    def ref(items, i):
        if type(i) is not int or not 0 <= i < len(items):
            raise ValueError('Out of range table reference')
        return items[i]

    source = ref(trim['modules'], stage['m'])
    if row['kind'] != 'render' or stage.get('entryPoint') != 'main':
        return None
    desc = copy.deepcopy(row['desc'])
    desc['layout'] = [ref(base['bgls'], g['g']) for g in ref(base['pls'], desc['layout']['p'])]
    for k in ('vertex', 'fragment'):
        desc[k]['module'] = ref(base['modules'], desc[k]['module']['m'])
    # Only the specialized WGSL may have crossed a text-mode writer.
    # Original lookup source, constants, formats and layout stay exact.
    return digest(json.dumps([desc, stage['entryPoint'], source.replace('\r\n', '\n')],
                             sort_keys=True, separators=(',', ':')).encode())


def restore(pack, before, after, *, reviewed=None, immersive=None, same_materials=False):
    """Pass an author-approved (before_sha, after_sha) tuple. Never infer world eligibility."""
    if immersive is not False or same_materials is not True or not reviewed:
        return pack
    try:
        if (digest(before), digest(after)) != reviewed:
            return pack
        header, body, code = pack.splitlines()
        old, new = before.splitlines(), after.splitlines()
        if old[:2] != new[:2] or len(old) != 3 or len(new) != 3:
            return pack
        profile, prior = json.loads(header), json.loads(old[0])
        del profile['engine'], prior['engine']
        if profile != prior or profile['version'] != 1:
            return pack
        base, trim = json.loads(body), json.loads(code)
        library, source, result = json.loads(old[1]), json.loads(old[2]), json.loads(new[2])
        if source['pipelines'] != result['pipelines'] or len(source['modules']) != len(result['modules']):
            return pack
        edits = {}
        for row, slots in zip(library['pipelines'], source['pipelines'], strict=True):
            slot = (slots or {}).get('fragment')
            if not slot:
                continue
            key = _key(library, row, source, slot)
            value = result['modules'][slot['m']]
            if key and edits.setdefault(key, value) != value:
                return pack
        candidates, blocked = {}, set()
        for row, slots in zip(base['pipelines'], trim['pipelines'], strict=True):
            for kind, slot in (slots or {}).items():
                key = _key(base, row, trim, slot) if kind == 'fragment' else None
                value = edits.get(key)
                i = slot['m']
                if not value or candidates.setdefault(i, value) != value:
                    blocked.add(i)
        changed = False
        for i in candidates.keys() - blocked:
            value = candidates[i]
            if trim['modules'][i].replace('\r\n', '\n') != value.replace('\r\n', '\n'):
                trim['modules'][i] = value
                changed = True
        if changed:
            return b'\n'.join((header, body, json.dumps(trim, separators=(',', ':')).encode())) + (
                b'\n' if pack.endswith(b'\n') else b'')
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        pass
    return pack
