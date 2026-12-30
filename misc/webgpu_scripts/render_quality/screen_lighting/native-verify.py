"""Validate fixed-camera and moving-camera captures produced by test.gd."""
from pathlib import Path
from PIL import Image
import numpy as np, sys, json
folder=Path(sys.argv[1] if len(sys.argv)>1 else "logs")
def rgb(name):
 return np.asarray(Image.open(folder/(name+'.png')).convert('RGB')).astype(np.int16)
base,lit,diag,motion,cut=map(rgb,['base','lit','diag','motion','cut'])
assert base.shape==lit.shape==diag.shape==motion.shape==cut.shape==(288,512,3)
def count(a): return int(np.count_nonzero(a))
def control(a):
 return {key:count(a[:,:,i]) for i,key in enumerate(('visibility','reflection','history'))}
d=np.abs(lit-base)
# Focal strip on the reflection of the planar wall, no floor contact visible.
strip=diag[150:185,125:177,1]>0
holes=count(strip[:-2]&(~strip[1:-1])&strip[2:])
obj=((base[:,:,2]>base[:,:,0]*2)&(base[:,:,2]>125))
r={'diag':control(diag),'motion':control(motion),'cut':control(cut),
   'changed':count(np.max(d,axis=2)),'peak':int(d.max()),'sky_changed':count(d[:34]),
   'floor_single_line_holes':holes,'floor_positive':count(strip),
   'moving_pixels_with_history_in_original_blue_box':count(motion[:,:,2][obj]),
   'still_pixels_with_history_in_original_blue_box':count(diag[:,:,2][obj])}
print(json.dumps(r,indent=2))
assert r['diag']['reflection']>0 and r['diag']['visibility']>0 and r['diag']['history']>0
assert 0<r['motion']['history']<r['diag']['history'] and r['cut']['history']==0
assert r['changed']>0 and r['sky_changed']==0
assert r['moving_pixels_with_history_in_original_blue_box']<r['still_pixels_with_history_in_original_blue_box']
assert holes<10
