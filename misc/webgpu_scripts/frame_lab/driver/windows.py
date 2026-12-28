"""Read ?perfcounters console text on stdin. Emit one JSON record per complete window."""
import json,re,sys
def parse(lines):
    tags=['WGPUPERF','WGPUATTR0','WGPUATTR1','WGPUBUNDLE_EPOCH']
    window={}
    expected=0
    for line in lines:
        token=re.search(r'\b('+'|'.join(tags)+r')\s+',line)
        if not token: continue
        tag=token[1]
        if tag==tags[0]:
            window={}
            expected=0
        if tag!=tags[expected]:
            raise ValueError('Incomplete or interleaved windows')
        window.update({key:int(n) for key,n in re.findall(r'(\w+)=(-?\d+)',line[token.end():])})
        expected+=1
        if expected==len(tags):
            total=window['eligible']
            hits=window['fastpath']+window['hash_hit']
            if hits<0 or total<hits: raise ValueError('Invalid eligible count')
            window['eligible_hit_rate']=hits/total if total else None
            yield window
            expected=0
    if expected: raise ValueError('Incomplete final window')

if __name__=='__main__':
    if sys.argv[1:]==['--test']:
        fixture=['WGPUPERF fastpath=2 hash_hit=1','WGPUATTR0 eligible=4','WGPUATTR1 push_bytes=32','WGPUBUNDLE_EPOCH epoch=8']
        assert [x['eligible_hit_rate'] for x in parse(fixture*2)]==[.75,.75]
        assert next(parse(['WGPUPERF fastpath=0 hash_hit=0','WGPUATTR0 eligible=0']+fixture[2:]))['eligible_hit_rate'] is None
        try: list(parse(fixture[:2]))
        except ValueError: pass
        else: raise AssertionError('Incomplete window accepted')
        print('PASS repeated, empty and incomplete driver windows')
    else:
        for row in parse(sys.stdin): print(json.dumps(row))
