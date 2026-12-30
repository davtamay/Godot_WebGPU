"""Offline, explicit opt-in only. Rewrite trusted RSCC MultiMesh buffers, not nodes or meshes."""
from collections import Counter
from pathlib import Path
import argparse
import json
import struct
import numpy as np
from batch_partition import balanced, observations, fit
from multimesh_buffers import inspect, unpack_scene
from defer_pck import check

def repack(raw,old,data):
    import zstandard
    check(len(old)==len(data),'Unbalanced rewrite')
    block,=struct.unpack_from('<I',raw,8)
    count=len(data)//block+1
    sizes=struct.unpack_from('<%dI'%count,raw,16)
    out=bytearray(raw[:16+4*count])
    at=len(out)
    encoder=zstandard.ZstdCompressor(level=5)
    for index,size in enumerate(sizes):
        offset=index*block
        part=data[offset:offset+block]
        item=raw[at:at+size] if old[offset:offset+block]==part else encoder.compress(part)
        at+=size
        struct.pack_into('<I',out,16+4*index,len(item))
        out.extend(item)
    out.extend(b'RSCC')
    check(unpack_scene(out)==data,'Invalid recompression')
    return bytes(out)

def rebalance(raw,selected,partitions):
    check(raw[:4]==b'RSCC','Need compressed Godot v6 scene')
    old,offsets,records=inspect(raw)
    check(len(partitions)==len(selected)>1,'Changed batch count')
    check(len({g['id'] for g in selected})==len(selected),'Shared resource')
    check(len({(g['shadow'],g['mesh'],g['layers'],g['bias'],g['gi']) for g in selected})==1,'Different mesh or shadows')
    check(len({records[g['id']][0]['mesh'] for g in selected})==1,'Different mesh reference')
    rows=np.concatenate([v['rows'] for v in selected])
    check(np.all(np.isfinite(rows)) and np.all(rows[:,3:]>0),'Invalid instance boxes')
    check(np.array_equal(np.sort(np.concatenate(partitions)),np.arange(len(rows))),'Instance membership')
    original=[]
    for group in selected:
        check(group['identity'] and group['reported'] and not any(group[k] for k in
              ('overrides','children','node_box','dynamic','range','custom','colors')),'Not a plain static leaf')
        row,loc=records[group['id']]
        check(set(row)=={'custom_aabb','transform_format','instance_count','mesh','buffer','script'} and
              row['script'] is None and row['instance_count']==len(group['rows']),'Unsupported properties')
        check((loc['buffer'][1],loc['instance_count'][1],loc['custom_aabb'][1])==(33,3,15),'Unsupported types')
        box=np.array(row['custom_aabb'])
        check(np.allclose(np.r_[box[:3]+box[3:]*.5,box[3:]*.5],group['parent'],rtol=1e-5,atol=1e-4),'Mismatched snapshot')
        start=loc['buffer'][0]+4
        original.extend(bytes(old[start+i*48:start+i*48+48]) for i in range(row['instance_count']))
    replacements=[]
    for group,ids in zip(selected,partitions):
        check(len(ids)>0,'Empty split')
        row,loc=records[group['id']]
        b=fit(rows[ids])
        parts={'custom_aabb':struct.pack('<6f',*(b[:3]-b[3:]),*(2*b[3:])),
               'instance_count':struct.pack('<I',len(ids)),
               'buffer':struct.pack('<I',len(ids)*12)+b''.join(original[i]for i in ids)}
        for k,data in parts.items():
            length=4+48*row['instance_count'] if k=='buffer' else len(data)
            replacements.append((loc[k][0],length,data))
    # Keep all objects and IDs. Internal offsets move only by the cumulative resized buffers.
    updated=bytearray()
    pos=0
    for start,n,payload in sorted(replacements):
        check(start>=pos,'Overlapping fields')
        updated.extend(old[pos:start])
        updated.extend(payload)
        pos=start+n
    updated.extend(old[pos:])
    for _,header,at in offsets:
        shift=sum(len(data)-n for start,n,data in replacements if start<at)
        struct.pack_into('<Q',updated,header,at+shift)
    result=repack(raw,old,updated)
    data,_,after=inspect(result)
    rebuilt=[]
    for group,ids in zip(selected,partitions):
        row,loc=after[group['id']]
        check(row['instance_count']==len(ids) and row['mesh']==records[group['id']][0]['mesh'],'Instance or mesh change')
        start=loc['buffer'][0]+4
        check(data[start:start+len(ids)*48]==b''.join(original[i] for i in ids),'Transform bytes changed')
        rebuilt.extend(bytes(data[start+48*i:start+48*(i+1)]) for i in range(len(ids)))
        box=np.array(row['custom_aabb'])
        check(np.all(rows[ids,:3]-rows[ids,3:]>=box[:3]) and np.all(rows[ids,:3]+rows[ids,3:]<=box[:3]+box[3:]),'Underbound split')
    check(Counter(rebuilt)==Counter(original),'Lost instance')
    for k in set(records)-{g['id'] for g in selected}:
        check(records[k][0]==after[k][0],'Unrelated group modified')
    return result

if __name__=='__main__':
    import hashlib
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scene',type=Path)
    parser.add_argument('snapshot',type=Path)
    parser.add_argument('policy',type=Path)
    parser.add_argument('output',type=Path)
    args=parser.parse_args()
    raw=args.scene.read_bytes()
    policy=json.loads(args.policy.read_bytes())
    check(policy.get('static_independent_instances') is True,'Requires explicit static-instance review')
    check(hashlib.sha256(raw).hexdigest()==policy['scene_sha256'],'Scene changed')
    snapshot=args.snapshot.read_bytes()
    check(hashlib.sha256(snapshot).hexdigest()==policy['snapshot_sha256'],'Snapshot changed')
    groups=json.loads(snapshot)['groups']
    selected=[g for g in groups if g['name'] in policy['paths']]
    check(len(selected)==len(set(policy['paths']))==len(policy['paths']),'Path list mismatch')
    check(len({g['id'] for g in groups})==len(groups),'Aliased resource')
    rows=np.concatenate([v['rows'] for v in selected])
    ids=balanced(rows,len(selected),observations(policy['views']),np.array(policy['levels']),policy['batch_cost'])
    output=rebalance(raw,selected,ids)
    with args.output.open('xb') as f:
        f.write(output)
    print(len(selected),'batches',len(rows),'transforms',len(raw),'to',len(output),'bytes')
