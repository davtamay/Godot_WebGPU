// Session 16. Deterministic synthetic replay. No connection to renderer quality controls.
import assert from 'node:assert/strict';
class Pacing {
    constructor() {
        this.level=1;
        this.switches=[];
        this.elapsed=0;
        this.reset();
    }
    reset() {
        this.load=null;
        this.warm=1;
        this.over=this.under=0;
        this.cool=2;
    }
    tick({hz,cpu,gpu,kind,recreated=false,fixed=false}) {
        assert.ok(Number.isFinite(hz) && hz>0);
        const dt=1/hz;
        const budget=1000/hz;
        this.elapsed+=dt;
        if(this.hz!==hz || recreated || fixed!==this.fixed) {
            this.hz=hz;
            this.fixed=fixed;
            this.reset();
        }
        if(fixed) {
            this.level=1;
            return;
        }
        this.cool=Math.max(0,this.cool-dt);
        this.warm=Math.max(0,this.warm-dt);
        // Only pixel and measured render-target bandwidth pressure are eligible.
        if(this.warm>0 || !Number.isFinite(gpu) || !Number.isFinite(cpu) ||
           !['pixel','target-bandwidth'].includes(kind) || cpu>=budget*0.9 || cpu>=gpu) {
            this.over=this.under=0;
            this.load=null;
            return;
        }
        const sample=gpu/budget;
        this.load=this.load===null ? sample : this.load+(sample-this.load)*(1-Math.exp(-dt/0.25));
        this.over=this.load>0.95 ? this.over+dt : 0;
        this.under=this.load<0.60 ? this.under+dt : 0;
        if(this.cool>0) return;
        if((this.level===1 && this.over>=0.5) || (this.level<1 && this.under>=3)) {
            this.level=this.level===1?0.85:1;
            this.switches.push(this.elapsed);
            this.cool=2;
            this.load=null;
            this.over=this.under=0;
        }
    }
}
for (const hz of [72,80,90,120]) {
    const b=1000/hz;
    const run=(controller,seconds,kind,ratio,extra={})=>{
        for(let j=0;j<hz*seconds;j++) controller.tick({hz,kind,cpu:0.3*b,gpu:b*ratio,...extra});
    };
    const p=new Pacing();
    run(p,1,'pixel',8);
    run(p,5,'pixel',0.8);
    run(p,5,'pixel',2,{cpu:2.1*b});
    run(p,5,'vertex',1.3);
    run(p,5,'pixel',null,{gpu:null});
    run(p,5,'pixel',1.3,{fixed:true});
    assert.equal(p.switches.length,0);
    run(p,4,'target-bandwidth',1.3);
    assert.equal(p.level,0.85);
    p.tick({hz,cpu:1,gpu:1,kind:'pixel',recreated:true});
    run(p,2,'pixel',0.4);
    assert.equal(p.level,0.85);
    run(p,3,'pixel',0.4);
    assert.equal(p.level,1);
    run(p,2,'pixel',1.4,{hz:hz===72?80:72,recreated:true});
    assert.equal(p.switches.length,2);
    const a=new Pacing();
    let adaptiveLate=0,staticLate=0,low=0;
    for(let frame=0;frame<1800*hz;frame++) {
        const t=frame/hz;
        const phase=t%90;
        const noise=0.015*Math.sin(t*19);
        const ratio=(phase<25?0.54:phase<65?1.13:0.81)+noise;
        const gpu=b*ratio*(0.25+0.75*a.level**2);
        if(gpu>b) adaptiveLate++;
        if(ratio>1) staticLate++;
        if(a.level<1) low++;
        a.tick({hz,cpu:0.28*b,gpu,kind:'pixel'});
    }
    assert.equal(a.switches.length,39);
    assert.ok(a.switches.slice(1).every((t,i)=>t-a.switches[i]>=2-1e-8));
    assert.ok(adaptiveLate<staticLate);
    console.log(JSON.stringify({synthetic:true,hz,minutes:30,frames:1800*hz,staticLate,adaptiveLate,low,changes:a.switches.length}));
}
