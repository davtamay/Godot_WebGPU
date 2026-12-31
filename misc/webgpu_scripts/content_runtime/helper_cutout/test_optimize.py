"""python -B test_optimize.py /path/to/flat.pack /path/to/immersive.pack"""
import sys,json
from pathlib import Path
from optimize import optimize
def run(raw):return optimize(raw,enabled=True,immersive=False)
def mutate(raw,change):
 h,b,t=raw.splitlines()
 data=json.loads(t)
 change(data)
 return h+b'\n'+b+b'\n'+json.dumps(data,separators=(',',':')).encode()
def test(original,xr):
 changed=run(original)
 assert changed!=original and changed.splitlines()[:2]==original.splitlines()[:2]
 old,new=[json.loads(p.splitlines()[2]) for p in [original,changed]]
 assert old['pipelines']==new['pipelines']
 assert [i for i,(a,b) in enumerate(zip(old['modules'],new['modules']))if a!=b]==[25,27]
 for i in [25,27]:
  a,b=old['modules'][i],new['modules'][i]
  assert sorted(a.splitlines()+['  }','  if (!(v_35)) {'])==sorted(b.splitlines())
  assert b.index('textureSampleBias(m_texture_albedo')<b.index('discard;')<b.index('textureSampleBias(m_texture_metallic')<b.index('textureSampleBias(m_texture_normal')<b.index('return;')
  assert a[a.index('    return;'):]==b[b.index('    return;'):]
 assert optimize(original)==optimize(original,enabled=True)==original
 for raw in [xr,None,b'',b'broken',changed,mutate(original,lambda t:t['modules'].__setitem__(27,'foreign')),mutate(original,lambda t:t['pipelines'][21]['vertex'].update(m=25)),mutate(original,lambda t:t['pipelines'][21]['fragment'].update(entryPoint='other')),mutate(original,lambda t:t['pipelines'].pop())]:
  assert run(raw)==raw
 print('PASS unchanged sample calls, late return, lighting tail, layout, XR and malformed gates')
if __name__=='__main__':test(*(Path(p).read_bytes()for p in sys.argv[1:]))
