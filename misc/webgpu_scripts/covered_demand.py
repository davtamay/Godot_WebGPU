"""Generate a pinned descriptor supplement from repeated native WebGPU demand traces."""
import copy,hashlib,json,re

def sha(b):
    return hashlib.sha256(b).hexdigest()

def encode(raw, first, repeat):
    if not isinstance(first,list) or not 0<len(first)<=16 or first!=repeat:
        raise ValueError("Need two identical bounded startup demand captures")
    header,content,trim=map(json.loads,raw.splitlines())
    if header.get("version")!=1 or len(trim['pipelines'])!=len(content['pipelines']):
        raise ValueError("Unsupported native pack")
    layouts=[[content['bgls'][g['g']] for g in pl] for pl in content['pls']]
    rows=[]
    for desc in copy.deepcopy(first):
        if set(desc)-{'vertex','fragment','layout','primitive','multisample','depthStencil'} or 'vertex' not in desc:
            raise ValueError('Expected render descriptor')
        layout=desc['layout']
        if not isinstance(layout,str) or not layout.startswith('l['):
            raise ValueError('Explicit layout required')
        desc['layout']={'p':layouts.index(json.loads(layout[1:]))}
        for name in ('vertex','fragment'):
            if name not in desc:continue
            obj=desc[name]
            key=obj['module']
            if not isinstance(key,str) or not re.fullmatch('m[0-9]+',key) or int(key[1:])>=len(content['modules']) or obj.get('entryPoint')!='main':
                raise ValueError('Unknown shader module or entry')
            obj['module']={'m':int(key[1:])}
        row={'kind':'render','desc':desc}
        if any(r['desc']==desc for r in content['pipelines']+rows):
            raise ValueError("Duplicate descriptor")
        rows.append(row)
    spec=dict(v=1,base=sha(raw),count=len(content['pipelines']),rows=rows)
    data=json.dumps(spec,separators=(',',':'),sort_keys=True,allow_nan=False)
    if len(data)>65536:raise ValueError("Supplement too large")
    return dict(data=data,sha=sha(data.encode()))


def instrument(source):
    """Instrument an unminified development loader. No recorder is shipped."""
    start='const entry = lookup(kind, desc, true);'
    if source.count(start)!=1:
        raise ValueError('Expected one pipeline request hook')
    return source.replace(start,start+"""
                const trace = window['__godotCaptureCovered'];
                if (trace && trace.base === manifest?.base && !entry && kind === 'render' &&
                        desc.layout && desc.layout !== 'auto' && !window.__godotXRSession &&
                        !window.document.hidden && !window.__godotCoveredDemand && !proof?.watch &&
                        Array.isArray(trace.rows) && trace.rows.length <= 16) {
                    const row = canonical(desc, engineRef);
                    if (row.layout?.startsWith?.('l[') && JSON.stringify(row).length <= 65536) trace.rows.push(row);
                }""")


if __name__=='__main__':
    import argparse
    from pathlib import Path
    cli=argparse.ArgumentParser(description=__doc__)
    actions=cli.add_subparsers(dest='task',required=True)
    capture=actions.add_parser('instrument')
    capture.add_argument('loader',type=Path)
    capture.add_argument('output',type=Path)
    cook=actions.add_parser('plan')
    cook.add_argument('pack',type=Path)
    cook.add_argument('traces',nargs=2,type=Path)
    args=cli.parse_args()
    if args.task=='instrument':
        code=instrument(args.loader.read_text(encoding='utf8'))
        with args.output.open('x',encoding='utf8',newline='\n') as out:
            out.write(code)
    else:
        raw=args.pack.read_bytes()
        traces=[json.loads(p.read_bytes()) for p in args.traces]
        if any(t.get('base')!=sha(raw) for t in traces):
            raise ValueError('Wrong pack digest')
        print(json.dumps(encode(raw,*(t['rows'] for t in traces)),separators=(',',':')))
