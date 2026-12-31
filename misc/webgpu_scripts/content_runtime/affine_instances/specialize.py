"""Guarded fast path for a reviewed affine MultiMesh vertex entry point.
Only the exact source string qualifies. Unknown, XR and untrimmed shaders pass through.
"""
from hashlib import sha256
import json

PIN='8070d611340ddea238111d8259ffa19e3e8b5f4ec489ecbea16ffa0091786374'
MODEL='  let v_83 = (v_82 * (v_54 * v_73));'
NORMAL='(mat3x3<f32>(v_82[0u].xyz, v_82[1u].xyz, v_82[2u].xyz) * (v_68 * mat3x3<f32>(v_73[0u].xyz, v_73[1u].xyz, v_73[2u].xyz)))'
GUARD="""  var v_83 : mat4x4<f32>;
  var gd_affine_normal : mat3x3<f32>;
  let gd_plain = ((instances.rows[(v_56 + 3u)].x & 16u) == 0u);
  let gd_identity = all(v_51 == vec4<f32>(1.0f, 0.0f, 0.0f, 0.0f)) &
                    all(v_52 == vec4<f32>(0.0f, 1.0f, 0.0f, 0.0f)) &
                    all(v_53 == vec4<f32>(0.0f, 0.0f, 1.0f, 0.0f));
  if (gd_plain & gd_identity) {
    v_83 = (v_82 * v_73);
    gd_affine_normal = mat3x3<f32>(v_83[0u].xyz, v_83[1u].xyz, v_83[2u].xyz);
  } else {
    v_83 = (v_82 * (v_54 * v_73));
    gd_affine_normal = """+NORMAL+""";
  }"""
def rewrite(code):
    if sha256(code.encode()).hexdigest()!=PIN:
        raise ValueError('Unreviewed affine instance shader')
    if code.count(MODEL)!=1 or code.count(NORMAL)!=1:
        raise ValueError('Shader interface drift')
    return code.replace(NORMAL,'gd_affine_normal').replace(MODEL,GUARD)

def module(pack):
    lines=pack.splitlines()
    if len(lines)!=3:raise ValueError('Unexpected render pack')
    trimmed=json.loads(lines[2])
    matches=[i for i,code in enumerate(trimmed['modules'])if sha256(code.encode()).hexdigest()==PIN]
    if len(matches)!=1:raise ValueError('Need the exact trimmed affine vertex shader once')
    i=matches[0]
    rows=[row for row in trimmed['pipelines']if row and row.get('vertex',{}).get('m')==i]
    if not rows:raise ValueError('Affine module is not used as a vertex stage')
    return trimmed['modules'][i]

def install(index_js,pack):
    """Return index.js text with an exact shader substitution before GPU creation.
    Render pack identities, material keys and recorded pipeline descriptors stay unchanged.
    """
    if isinstance(index_js,bytes):index_js=index_js.decode()
    src=module(pack)
    after=rewrite(src)
    block="const createModule = device['createShaderModule'].bind(device);"
    if index_js.count(block)!=1 or 'gdAffineOriginal' in index_js:
        raise ValueError('Unsupported host or already installed')
    checks=json.dumps(src,separators=(',',':'))
    snippet="""const gdAffineCreate = device['createShaderModule'].bind(device);
        const gdAffineOriginal = """+checks+""";
        const gdAffineStats = globalThis.godotAffineStats || (globalThis.godotAffineStats = {created:0});
        const createModule = function(desc, permit) {
            if (!permit || !desc || desc.code !== gdAffineOriginal) return gdAffineCreate(desc);
            const updated = desc.code.replace("""+json.dumps(NORMAL)+""", 'gd_affine_normal').replace("""+json.dumps(MODEL)+""", """+json.dumps(GUARD)+""");
            gdAffineStats.created++;
            return gdAffineCreate(Object.assign({},desc,{code:updated}));
        };"""
    import re
    code=json.loads(pack.splitlines()[2])
    if len(code['pipelines'])!=97 or code['modules'].index(src)!=26:raise ValueError('Expected mono layout')
    caller=r"(sharedCode\.set\(code, createModule\(\{\s*code\s*\})(\)\);)"
    result,n=re.subn(caller,r"\1, pack['pipelines'].length===97 && stage==='vertex' && i===26\2",index_js)
    if n!=1:raise ValueError('Unexpected module caller')
    return result.replace(block,snippet)
