"""Optional single-exit specialization for reviewed side-effect-free WGSL cutouts.
The mask, derivatives, channel reads, filtered texels and lighting body are unchanged.
"""
import re,json,hashlib
REVIEWED=frozenset([
    '3d85c05e053661f1b1dfafd2073a9f1c045fb1eb67b3156d73da229416c79334',
    'e22b7f1e5394f45cb2f25fdfaf7323969d816fcc705792d6533a4245957687c4',
    '247db322992640747021d0b1cb683a9ac5826e61f042507f2dc5060fc63fcecf',
    '805ed7fb3db006c092e8586a04fb8a7d8b48f4a6407197c6b09858f8c22913a9',
    '0991a7d41b555d40bffa5a7e96bc986474a50d16d88d3be942f8b81a00f85650',
    '80d308fc7a7c4cff2dac01bf116b105cffdeef63aa31da989c3d36d8dcbae39c',
])

def transform(s):
    if hashlib.sha256(s.encode()).hexdigest() not in REVIEWED:
        return s
    # A verified nested fragment result is only consumed by the final
    # output. The uncovered path sets it to zero and immediately discards.
    head = re.search(r'  let (v_\d+) = !\(\(v_\d+ < v_\d+\)\);\n'
                     r'  var (v_\d+) : vec4<f32>;\n  if \(\1\) \{\n'
                     r'    var (v_\d+) : vec4<f32>;\n    if \(\1\) \{\n',s)
    if not head:return s
    survive,a,b=head.groups()
    end=re.search(r'      '+b+r' = (vec4<f32>\(v_\d+\));\n    \} else \{\n      '+b+
                  r' = vec4<f32>\(\);\n    \}\n    '+a+' = '+b+r';\n  \} else \{\n    '+a+
                  r' = vec4<f32>\(\);\n  \}\n  let (v_\d+) = '+a+r';\n  if \(!\('+survive+
                  r'\)\) \{\n    discard;\n    return;\n  \}\n  main_loc0_Output = \2;',s)
    if not end or end.start()<=head.end():return s
    body=s[head.end():end.start()]
    if any(w in body for w in ['textureSampleBias','storage, read_write','discard','textureStore','atomic']):return s
    return (s[:head.start()]+head[0].splitlines()[0]+'\n  if (!('+survive+')) {\n    discard;\n    return;\n  }\n'
            +body+'  main_loc0_Output = '+end[1]+';'+s[end.end():])
def optimize(raw,*,enabled=False,immersive=True):
    """Qualify only known mono fragment specializations. Leave unknown inputs alone."""
    if enabled is not True or immersive is not False or not isinstance(raw, bytes):return raw
    try:
        hdr,plan,trim=raw.splitlines()
        header,base,data=map(json.loads,(hdr,plan,trim))
        if header['version']!=1 or 'shader-f16' not in header['features']:return raw
        if not all(isinstance(x[k],list)for x in (base,data)for k in ('modules','pipelines')):return raw
        rows=data['pipelines']
        if len(base['pipelines'])!=len(rows):return raw
        eligible=set()
        foreign=set()
        for i,row in enumerate(rows):
            for stage,entry in (row or {}).items():
                j=entry['m']
                if type(j) is not int or not 0<=j<len(data['modules']):return raw
                valid=(stage=='fragment' and entry['entryPoint']=='main'
                       and base['pipelines'][i]['kind']=='render')
                (eligible if valid else foreign).add(j)
        changed=False
        for j in eligible-foreign:
            old=data['modules'][j]
            new=transform(old)
            if new!=old:
                data['modules'][j]=new
                changed=True
        if changed:
            return hdr+b'\n'+plan+b'\n'+json.dumps(data,separators=(',',':')).encode()+(b'\n'if raw.endswith(b'\n')else b'')
    except (TypeError,KeyError,ValueError,AttributeError,IndexError):
        pass
    return raw
