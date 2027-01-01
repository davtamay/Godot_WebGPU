"""Explicit opt-in for a pinned export with at most one compact lightmap per view.

This is a whole-program invariant. Never use for dynamic scene overlays, mods
or two simultaneous lightmaps. Keep every original descriptor and fallback.
"""
from copy import deepcopy
from hashlib import sha256
import json
import re


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def recipe(code):
    """Recognize only Godot's compact lightmap index, and identical arms."""
    decl = r'@group\(1u\) @binding\((7\d\d)u\) var (v_\d+) : texture_2d_array<f32>;'
    table = {int(n): v for n, v in re.findall(decl, code)}
    if 704 not in table:
        return []
    check(code.isascii() and len({table.get(i) for i in range(704,720)} - {None}) == 16, 'binding array')
    source = re.findall(r'\bofs = (v_\d+)\(&\((param_\d+)\)\);', code)
    check(len(source) == 1 and code.count(' ofs = ') == 1, 'ambiguous slot')
    fun, param = source[0]
    prefix = r'fn '+fun+r'\(index : ptr<function, u32>\) -> u32 \{\s*'
    plain = r'return \*\(index\);\s*\}'
    select = (r'let (v_\d+) = \(\(v_\d+\(\) & 128u\) != 0u\);\s*'
              r'return select\(\*\(index\), 0u, \1\);\s*\}')
    check(re.search(prefix+plain,code) or re.search(prefix+select,code), 'identity or zero')
    check(re.search(r'\b'+param+r' = \(instances\.rows\[[^\n]+\]\.z & 65535u\);',code), 'compact index')
    patch = []
    for m in re.finditer(r'switch\((v_\d+)\) \{\s*default: \{\s*([^{}]+?;)\s*\}(?:\s*case \d+u: \{[^{}]+\}){16}\s*\}',code):
        if not re.search(r'let '+m[1]+r' = ofs;',code[max(0,m.start()-512):m.start()]):
            continue
        cases = re.findall(r'case (\d+)u: \{\s*([^{}]+?;)\s*\}',m[0])
        check([n for n,_ in cases] == list(map(str,range(16))), 'case order')
        first = r'\b'+table[704]+r'\b'
        check(cases[0][1] == m[2] and re.search(first,m[2]), 'default texture')
        for i,stmt in cases:
            check(re.sub(first,table[704+int(i)],m[2]) == stmt, 'different branch math')
        patch.append([m.start(),m.end(),m.start(2),m.end(2)])
    check(len(patch) == 10, 'unexpected lightmap switch shape')
    return patch[::-1]


def specialize_group(group: dict, rows: list[int]) -> dict:
    """Use only after pinning the group, project, and scene pack inputs at export."""
    check(group['v'] == group['header']['version'] == 1 and rows and len(set(rows)) == len(rows), 'revision or rows')
    result = deepcopy(group)
    for i in rows:
        check(type(i) is int and 0 <= i < len(result['rows']), 'row index')
        row = result['rows'][i]
        frag = row['d']['fragment']
        check('fragment' not in row['stages'] and frag['entryPoint']=='main' and frag['constants']=={'3':0}, 'unsupported variant')
        code = result['modules'][frag['module']]
        check(re.findall(r'@id\([^\n;]+;',code) == ['@id(3) override sc_emulate_point_size : bool = false;'], 'unknown override')
        cuts = recipe(code)
        check(cuts, 'no lightmap')
        for a,b,c,d in cuts:
            code = code[:a]+code[c:d]+code[b:]
        if code not in result['trim']:
            result['trim'].append(code)
        row['stages']['fragment'] = {'entryPoint':'main','m':result['trim'].index(code)}
    check(len(result['trim'])<=256,'trim capacity')
    return result


def _install(js, anchor, definitions, revision, cuts, proof):
    check(re.fullmatch('[0-9a-f]{64}',proof) and cuts and js.count(anchor)==1, 'proof, selection or engine revision')
    definitions = definitions.replace('@revision',revision).replace('@proof',proof).replace('@cuts',json.dumps(cuts,separators=(',',':')))
    return js.replace(anchor,definitions+anchor)


def install_xr(js: str, raw: bytes, groups: list[str], proof: str) -> str:
    """Inject offsets only. Bind to the verified XR digest and a host-supplied project proof."""
    h,pack,trim = map(json.loads,raw.splitlines())
    check(h['version']==1 and len(pack['pipelines'])==len(trim['pipelines']), 'XR revision')
    cuts = {}
    rows = {}
    for i,row in enumerate(pack['pipelines']):
        stage = trim['pipelines'][i]
        if row.get('group') not in groups or not stage or stage.get('fragment') or not row['desc'].get('fragment'):
            continue
        m = row['desc']['fragment']['module']['m']
        patch = recipe(pack['modules'][m])
        if patch:
            cuts[m] = patch
            rows[i] = m
    check(set(groups)=={pack['pipelines'][i]['group'] for i in rows}, 'unmatched group')
    start = 'const prepare = function(entry, index, recipe) {'
    target = 'promise = make(trimmed(desc, stages)).catch(function() {'
    check(js.count(target)==1 and 'await verifiedXRPack(text, xrDigest,' in js, 'XR verification')
    defs = """
            const xrSingle = xrDigest === '@revision' ? @cuts : null;
            const xrLightmapModules = new Map();
            function xrLightmap(desc, stages, index, entry) {
                const fallback = trimmed(desc, stages);
                try {
                    if (!xrSingle || stages.fragment || window.godotSingleLightmapProof?.() !== '@proof') return fallback;
                    const m = xrSingle.rows[index];
                    if (m === undefined || m !== entry.desc.fragment?.module?.m || pack.pipelines[index] !== entry) return fallback;
                    if (!xrLightmapModules.has(m)) {
                        let code = pack.modules[m];
                        for (const [a,b,c,d] of xrSingle.cuts[m]) code = code.slice(0,a)+code.slice(c,d)+code.slice(b);
                        xrLightmapModules.set(m, createModule({code}));
                    }
                    stats.xrSingleLightmap = (stats.xrSingleLightmap || 0)+1;
                    return {...fallback, fragment:{...fallback.fragment,module:xrLightmapModules.get(m)}};
                } catch { return fallback; }
            }
            """
    js = _install(js,start,defs,sha256(raw).hexdigest(),dict(rows=rows,cuts=cuts),proof)
    return js.replace(target,target.replace('trimmed(desc, stages)','xrLightmap(desc, stages, index, entry)'))


def install_group(js: str, raw: bytes, rows: list[int], proof: str) -> str:
    """Equivalent flat group specialization with zero added shader payload."""
    group = json.loads(raw)
    specialize_group(group,rows)
    cuts = {i:recipe(group['modules'][group['rows'][i]['d']['fragment']['module']]) for i in rows}
    start = 'const issue = ({\n\t\t\t\td,\n\t\t\t\tstages,'
    target = 'code = cut ? g.trim[cut.m] : g.modules[d[k].module];'
    check(js.count(target)==1 and 'b.sha === manifest.groups' in js, 'group verification')
    defs = """
            const single = b.sha === '@revision' ? @cuts : null;
            function compactLightmap(k, i, code) {
                if (!single || k !== 'fragment' || !single[i]) return code;
                try {
                    if (window.godotSingleLightmapProof?.() !== '@proof') return code;
                    let out = code;
                    for (const [a,b,c,d] of single[i]) out = out.slice(0,a)+out.slice(c,d)+out.slice(b);
                    return out;
                } catch { return code; }
            }
            """
    js = _install(js,start,defs,sha256(raw).hexdigest(),cuts,proof)
    return js.replace(target,'code = cut ? g.trim[cut.m] : compactLightmap(k,i,g.modules[d[k].module]);')
