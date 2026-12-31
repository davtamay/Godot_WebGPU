"""Move the coverage test forward, keeping helper lanes through material sampling.
No derivative or texture call is replaced, or put on a divergent return path.
"""
import json,hashlib
def digest(s):
    return hashlib.sha256(s if isinstance(s,bytes) else s.encode()).hexdigest()
REVIEWED = {
    25:"9bf73a8fa79835afd1a8cacfa14398ba3529f0dd9ef3dbd6700edceb01b8179d",
    27:"77c5fb9550882f29a5e6cb9e2a37e2758926d5e0565289a910f7b77429e26021",
}
LAYOUT="eb007f278788b913455d2b565f0ac33ec5d0f663a8a9f7871f1d5ec999749c6a"

def transform(code):
    if digest(code) not in REVIEWED.values():
        raise ValueError("Unreviewed fragment")
    a=code.index("  let v_5 = -(normalize(main_loc0_Input));")
    b=code.index("  let v_8 = clamp(",a)
    c=code.index("  let v_11 =",b)
    d=code.index("  _ = (v_30 < v_33);",c)
    e=code.index("    return;",d)
    material=code[c:d].splitlines(keepends=True)
    alpha=[s for s in material if any(s.startswith(f"  let v_{n} = ")for n in (20,21,30,33))]
    if len(alpha)!=4 or code[d:e].count("discard;")!=1:raise ValueError("Unexpected alpha comparison")
    test=code[d:e]+"  }\n"
    keep="".join(s for s in material if s not in alpha)
    return code[:a]+code[b:c]+"".join(alpha)+test+code[a:b]+keep+"  if (!(v_35)) {\n"+code[e:]

def optimize(raw,*,enabled=False,immersive=True):
    if enabled is not True or immersive is not False or not isinstance(raw,bytes):return raw
    try:
        header,base,trim=raw.splitlines()
        if digest(base)!=LAYOUT:return raw
        t=json.loads(trim)
        if len(t["pipelines"])!=97 or len(t["modules"])!=71:return raw
        hits=set()
        for row in t["pipelines"]:
            for stage,entry in (row or {}).items():
                i=entry["m"]
                if type(i) is not int or not 0<=i<len(t["modules"]):return raw
                if i in REVIEWED:
                    if stage!="fragment" or entry["entryPoint"]!="main":return raw
                    hits.add(i)
        if hits!=set(REVIEWED):return raw
        for i,sha in REVIEWED.items():
            code=t["modules"][i]
            if digest(code)!=sha:return raw
            t["modules"][i]=transform(code)
        return header+b"\n"+base+b"\n"+json.dumps(t,separators=(",",":")).encode()+(b"\n" if raw.endswith(b"\n") else b"")
    except (ValueError,KeyError,AttributeError,TypeError,IndexError):
        return raw
