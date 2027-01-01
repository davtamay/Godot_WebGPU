"""Bind readiness counts to verified render-group rows during export."""
from pathlib import Path
import hashlib,json,re
def sha(data):return hashlib.sha256(data).hexdigest()
def parsed_json(source):
    def unique(items):
        result=dict(items)
        if len(items)!=len(result):raise ValueError('Duplicate property')
        return result
    return json.loads(source,object_pairs_hook=unique)
def setting(cfg,name):
    if not re.fullmatch(r'[A-Za-z_$][A-Za-z0-9_$]*',name):raise ValueError('Invalid property name')
    key='window.'+name+'='
    matches=[line for line in cfg.splitlines() if line.startswith(key)]
    if len(matches)!=1 or not matches[0].endswith(';'):raise ValueError('Missing or repeated export setting '+name)
    return matches[0],parsed_json(matches[0][len(key):-1])
def verified_rows(group_id,meta,base,header,data):
    if len(data)!=meta['bytes'] or sha(data)!=meta['sha']:raise ValueError('Group digest or length mismatch')
    group=parsed_json(data)
    if group.get('v')!=1 or group.get('group')!=group_id or group.get('base')!=base or group.get('header')!=header:
        raise ValueError('Wrong group or recording')
    rows=group.get('rows')
    if not isinstance(rows,list) or not rows:raise ValueError('Empty group')
    def ref(table,i):
        if type(i)!=int or not 0<=i<len(table):raise ValueError('Invalid group index')
    for row in rows:
        d=row['d']
        ref(group['layouts'],d['layout'])
        ref(group['modules'],d['vertex']['module'])
        if 'fragment' in d:ref(group['modules'],d['fragment']['module'])
        for k,stage in row['stages'].items():
            if k not in ('vertex','fragment') or k not in d:raise ValueError('Invalid trim reference')
            ref(group['trim'],stage['m'])
    return len(rows)


def verified_counts(manifest, read, pack):
    """Validate every destination before emitting a host's transition counts."""
    base = sha(pack)
    groups = manifest['groups']
    if manifest['v'] != 1 or manifest['base'] != base or not isinstance(groups, dict) or not groups:
        raise ValueError('Wrong base or empty manifest')
    header = parsed_json(pack.splitlines()[0])
    counts = {}
    for name, item in groups.items():
        pin = item['sha']
        if not isinstance(name, str) or not name or not isinstance(pin, str) or not re.fullmatch('[a-f0-9]{64}', pin):
            raise ValueError('Invalid destination or digest')
        n = verified_rows(name, item, base, header, read('group-' + pin + '.json'))
        if n > 128:
            raise ValueError('Oversized render group')
        counts[name] = n
    return counts


def bind(cfg,root,bindings):
    """Return corrected config and counts. Supply {group_id: window_property}."""
    root=Path(root)
    _,manifest=setting(cfg,'__godotRenderGroups')
    pack=(root/'index.pipelines.pack').read_bytes()
    header=parsed_json(pack.splitlines()[0])
    base=sha(pack)
    if manifest['v']!=1 or manifest['base']!=base:raise ValueError('Wrong launch pack')
    if len(set(bindings.values()))!=len(bindings):raise ValueError('Repeated count property')
    stats={}
    for group_id,key in bindings.items():
        line,previous=setting(cfg,key)
        if type(previous)!=int or previous<=0:raise ValueError('Unexpected readiness count')
        meta=manifest['groups'][group_id]
        if not re.fullmatch(r'[a-f0-9]{64}',meta['sha']):raise ValueError('Malformed group digest')
        data=(root/('group-'+meta['sha']+'.json')).read_bytes()
        count=verified_rows(group_id,meta,base,header,data)
        cfg=cfg.replace(line,'window.'+key+'='+str(count)+';',1)
        stats[group_id]=(previous,count)
    return cfg,stats
def main():
    import argparse
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('export',type=Path,help='Web export with config.js and recorded groups')
    parser.add_argument('--bind',action='append',required=True,metavar='GROUP=COUNT_PROPERTY')
    parser.add_argument('--output',type=Path,help='New config file. Default checks without writing.')
    args=parser.parse_args()
    bindings={}
    for item in args.bind:
        group_id,sep,key=item.partition('=')
        if not sep or not group_id or group_id in bindings:parser.error('Expected unique GROUP=COUNT_PROPERTY')
        bindings[group_id]=key
    cfg=(args.export/'config.js').read_bytes().decode('utf8')
    fixed,counts=bind(cfg,args.export,bindings)
    print(json.dumps(counts,sort_keys=True))
    if args.output:
        with args.output.open('xb')as stream:stream.write(fixed.encode('utf8'))
    elif fixed!=cfg:
        parser.exit(1,'One or more readiness counts are stale.\n')
if __name__=='__main__':main()
