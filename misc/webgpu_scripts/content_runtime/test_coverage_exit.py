"""Check opt-in, fail-closed behavior, material reads and compiler compatibility."""
from pathlib import Path
import sys, json, subprocess, tempfile, re
from coverage_exit import optimize, transform, REVIEWED

def reads(s):
    return [v.strip() for v in s.splitlines() if re.search(r'textureSample|dpdx|dpdy|fwidth',v)]

def verify(file, tint=None):
    src=Path(file).read_bytes()
    assert optimize(src)==optimize(src,enabled=True)==src
    def run(b):
        return optimize(b,enabled=True,immersive=False)
    for value in [None,b'',src[:-50],b'\n'.join([b'{}']*3),src+b'\nother']:
        assert run(value)==value
    dst=run(src)
    assert dst!=src and run(dst)==dst
    a=src.splitlines()
    b=dst.splitlines()
    assert a[:2]==b[:2]
    trim=json.loads(a[-1])
    out=json.loads(b[-1])
    assert trim['pipelines']==out['pipelines']
    changed=[k for k,m in enumerate(trim['modules']) if m!=out['modules'][k]]
    assert len(changed)==len(REVIEWED)
    for k in changed:
        x,y=trim['modules'][k],out['modules'][k]
        assert transform(x+' ')==x+' '
        assert reads(x)==reads(y)
        assert x.count('discard;')==y.count('discard;')==1
        assert x[:x.index('  var ',x.index(' = !(('))]==y[:y.index('  if (!(',y.index(' = !(('))]
        assert x[x.rindex('  if (!('):x.index('  main_loc0_Output =')] in y
        assert x[x.index('@fragment'):]==y[y.index('@fragment'):]
        if tint:
            with tempfile.TemporaryDirectory()as tmp:
                for i,code in enumerate([x,y]):
                    p=Path(tmp)/f'{i}.wgsl'
                    p.write_text(code)
                    subprocess.run([tint,'--format','spirv','-o',str(p.with_suffix('.spv')),str(p)],check=True)
    for n in [True,-1,999999,'25']:
        data=json.loads(a[-1])
        next(row for row in data['pipelines'] if row and 'fragment' in row)['fragment']['m']=n
        bad=b'\n'.join([a[0],a[1],json.dumps(data).encode()])
        assert run(bad)==bad
    print('PASS',len(changed),'cutout shaders. Original coverage, material reads, lighting gradients and entry points.')
if __name__=='__main__':
    verify(*sys.argv[1:])
