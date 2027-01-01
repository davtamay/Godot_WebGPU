import struct, numpy as np,json
from pathlib import Path
b=Path('../vix/project722/coolguy.glb').read_bytes()
n=struct.unpack_from('<I',b,12)[0]
g=json.loads(b[20:20+n])
def arr(i):
 a=g['accessors'][i]
 v=g['bufferViews'][a['bufferView']]
 return np.frombuffer(b,{5126:'<f4',5123:'<u2',5121:'u1',5125:'<u4'}[a['componentType']],count=a['count']*dict(VEC2=2,VEC3=3,VEC4=4,SCALAR=1)[a['type']],offset=28+n+v.get('byteOffset',0)+a.get('byteOffset',0)).reshape(a['count'],-1)
models={}
for m in g['meshes']:
 p=m['primitives'][0]
 attrs={k:arr(i) for k,i in p['attributes'].items()}
 xyz=attrs['POSITION']
 models[m['name']]=attrs | {'tri':arr(p['indices']).reshape(-1,3)}
 if __name__=='__main__':print(m['name'],xyz.shape,xyz.min(0),xyz.max(0),list(attrs))
if __name__=='__main__': print([g['nodes'][k]['name'] for k in g['skins'][0]['joints']])
