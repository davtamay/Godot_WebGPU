import assert from 'node:assert/strict';
import fs from 'node:fs';
import {summarize} from './summarize-hold.mjs';

const [input,output] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(input,'utf8'));
const cadence = summarize(data.hold).timeline;
assert.equal(data.state,'done');
assert.deepEqual(data.errors,[]);
assert.deepEqual(data.starts.map(s=>s.timing),[false,true,true,false,true,false,false,true]);
assert.ok(data.frames.length === 24 && data.frames.every(f=>f.renderMs>0 && f.computeMs>0));
const median = a => { const sorted=[...a].sort((x,y)=>x-y); const n=sorted.length; return (sorted[(n-1)>>1]+sorted[n>>1])/2; };
const groups = p => {
    if (p.kind==='compute') return 'compute pipelines '+p.dispatches.map(d=>d[0]).join(',');
    return [p.format ?? 'canvas or unlabelled', p.size?.join('x') ?? '', 'samples '+(p.samples??'?'),
        p.colorLoad ?? '', p.depthLoad ?? '', p.colorResolve?'with resolve':''].join(' ').trim();
};
const windows = data.starts.map((start,i)=>{
    const frames=data.frames.filter(f=>f.at>=start.at && f.at<(data.starts[i+1]?.at??Infinity));
    assert.ok(frames.length);
    return {window:i+1, timing:start.timing, fps:cadence[i].fps, viewport_gpu_ms:cadence[i].gpu_ms,
        captured:frames.length, render_ms:median(frames.map(f=>f.renderMs)),
        compute_ms:median(frames.map(f=>f.computeMs)), first_to_last_pass_ms:median(frames.map(f=>f.spanMs)),
        frames:frames.map(f=>{
            const sums={}, work={};
            for (const p of f.passes) {
                const group=groups(p);
                sums[group]=(sums[group]??0)+p.ms;
                (work[group]??=[]).push(p.kind==='compute'?p.dispatches:[p.directDraws,p.directElements,p.indirectDraws,p.bundleIds]);
            }
            return {sums,work,skipped_passes:f.skippedPasses};
        })};
});
// Compare the two adjacent timestamp-enabled windows that bracketed the drop in the earlier hold.
const early=windows[1], late=windows[2];
const keys=new Set([...early.frames,...late.frames].flatMap(f=>Object.keys(f.sums)));
const changes=[...keys].map(group=>{
    const timings=w=>w.frames.map(f=>f.sums[group]??0);
    const descriptors=new Set([...early.frames,...late.frames].map(f=>JSON.stringify(f.work[group]??[])));
    const earlyMs=median(timings(early)), lateMs=median(timings(late));
    return {group, early_ms:earlyMs, late_ms:lateMs, delta_ms:lateMs-earlyMs,
        same_recorded_work_shape:descriptors.size===1};
}).sort((a,b)=>b.delta_ms-a.delta_ms);
const result={windows:windows.map(({frames,...w})=>({...w,skipped_passes:frames.map(f=>f.skipped_passes)})),
    adjacent_timed_windows:changes,
    scope:'Diagnostic GPU timestamps. The work signature describes command counts, dispatch sizes and bundle identities. Geometry coverage, shader data, device clocks and presented frame timing are unmeasured.'};
fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n');
