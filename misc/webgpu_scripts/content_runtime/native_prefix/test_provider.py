"""Exercise both host exports without Godot assets or a GPU. Needs Node, NumPy."""
import base64
import json
from pathlib import Path
import struct
import subprocess
import numpy as np
from provider import PagePlan,script,selector,order_rows

def reject(operation):
    try:
        operation()
    except ValueError:
        return
    raise AssertionError('malformed input accepted')

def main():
    rows=np.zeros((9,12),'<f4')
    rows[:,[0,5,10]]=1
    rows[:,3]=[1,1.2,25,4,14,12,34,6,0]
    rows[:,11]=[5,5.1,2,7,4,8,3,10,14]
    bounds=[0.,0.,0.,.4,.9,.3]
    key=(1,0,-4)
    page=struct.pack('<6i',10,*key,32,rows.size)+rows.tobytes()
    adjusted=rows.copy()
    adjusted[6,3]=12
    adjusted[6,7]=.2
    plan=PagePlan(page)
    reject(plan.finish)
    reject(lambda:plan.add(key,24,rows,adjusted,bounds,[9]))
    reject(lambda:plan.add(key,24,rows,adjusted,bounds,[1,1]))
    reject(lambda:plan.add(key,28,rows,adjusted,bounds))
    reject(lambda:plan.add(key,24,rows,adjusted,bounds,[1,2,3,4,5,6]))
    reject(lambda:plan.add(key,24,rows,adjusted,[0,0,0,-1,2,3]))
    wrong=adjusted.copy()
    wrong[0,0]=.3
    reject(lambda:plan.add(key,24,rows,wrong,bounds,[4]))
    plan.add(key,24,rows,adjusted,bounds,[4])
    reject(lambda:plan.add(key,24,rows,adjusted,bounds,[4]))
    meta=plan.finish()
    assert meta['rows']==8
    assert plan.output[24+4*48:24+5*48]==page[24+4*48:24+5*48]
    assert 'func apply_counts' in selector() and 'host.prepare' not in selector(True)
    enc=lambda value:base64.b64encode(value).decode()
    config=dict(raw=enc(page),out=enc(plan.output),source=script(),bulk=script(meta),box=bounds,
                order=order_rows(adjusted,bounds),adjusted=enc(adjusted.tobytes()))
    subprocess.run(['node',str(Path(__file__).with_suffix('.cjs'))],
                   input=json.dumps(config),text=True,check=True)

if __name__=='__main__':
    main()
