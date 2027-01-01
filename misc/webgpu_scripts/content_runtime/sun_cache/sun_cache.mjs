// Renderer-independent decision kernel. No WebGPU resources are allocated here.
// All input vectors are in one orthonormal light basis, with +Z toward the sun.
const validVersion = n => Number.isSafeInteger(n) && n >= 0;
const validID = s => typeof s === 'string' && s.length > 0 && s.length <= 256;
const finite = n => Number.isFinite(n) && Math.abs(n) < 1e7;
const vec = (v,n) => Array.isArray(v) && v.length === n && Array.from(v).every(finite);
const frozen = Object.freeze;
const catalogs = new WeakMap();
let catalogIndex = 0;
const mark = (r,keys) => keys.map(k=>r[k]);
const sanePose=f=>vec(f.eye,3)&&vec(f.forward,3)&&Math.abs(Math.hypot(...f.forward)-1)<1e-5;
const shape = ['transform','mesh','material','shader','lod','layer','instances','visibility','deformation'];
const alpha = ['texture','sampler','mips','uv','threshold'];
const scene = ['device','world','stream','light','projection','layer','pipeline','clock'];
const supported = f => f.api==='webgpu' && f.renderer==='mobile' && f.eyes===1 && f.xr===false &&
    f.mode==='orthogonal' && f.suns===1 && f.distance===60 && f.dynamicDistance===60 &&
    f.resolution===4096 && f.format==='depth32float' && f.samples===1 && f.filter==='pcf' &&
    f.angular===0 && f.complete===true && f.fullPrism===true && f.late===false &&
    f.lost===false && f.streamReady===true && f.resourcesReady===true &&
    f.motionDiscontinuity===false && f.frustumCertified===true && validID(f.worldID) && validID(f.deviceID);

// Caster IDs identify a surface and its whole source instance range. The caller
// advances the catalog version on registration changes or static-content edits.
export function certifyCasters(surfaces,version) {
    if(!Array.isArray(surfaces)||!validVersion(version))throw TypeError('Unversioned caster set');
    const seen=new Set(), immutable=[], live=[], records=[];
    for(const s of surfaces){
        if(!validID(s?.id)||seen.has(s.id))throw TypeError('Ambiguous caster identity');
        seen.add(s.id);
        const cutout=s.coverage==='cutout';
        const safe=s.reviewed===true && s.frozen===true && s.fullInstances===true &&
            s.moving===false && s.wind===false && s.skinned===false && s.displaced===false &&
            s.deforming===false && s.viewDependent===false && s.lodStable===true &&
            s.timeDependent===false && s.animated===false && s.complete===true &&
            mark(s,shape).every(validVersion) &&
            (s.coverage==='opaque' || (cutout && s.immutableAlpha===true &&
             s.residentMips===true && s.alphaTestStable===true && mark(s,alpha).every(validVersion)));
        if(!safe){live.push(s.id);continue;}
        immutable.push(s.id);
        records.push([s.id,s.coverage,...mark(s,shape),...(cutout?mark(s,alpha):[])]);
    }
    // No hash collision or caller-owned mutable arrays in the identity.
    const result=frozen({version,immutable:frozen(immutable),live:frozen(live),
        key:JSON.stringify([version,records,live])});
    if(!validVersion(++catalogIndex))throw RangeError("Exhausted caster generations");
    catalogs.set(result,catalogIndex);
    return result;
}

function box(f){
    const h=f.texel, depth=f.depthSpan, guard=f.guardTexels;
    if(!Array.isArray(f.corners)||f.corners.length!==8||!finite(h)||h<=0||
        !finite(depth)||depth<=0||!finite(f.casterCeiling)||!finite(f.pancake)||f.pancake<0||
        !validVersion(guard)||guard<1||guard>512||!finite(f.filterReach)||f.filterReach<0||
        !finite(f.biasReach)||f.biasReach<0||guard<f.filterReach+f.biasReach+1)return null;
    const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
    for(const p of f.corners){
        if(!vec(p,3))return null;
        for(let j=0;j<3;j++){lo[j]=Math.min(lo[j],p[j]);hi[j]=Math.max(hi[j],p[j]);}
    }
    for(let j=0;j<3;j++){
        if(hi[j]<=lo[j])return null;
        lo[j]-=h*guard;
        hi[j]+=h*guard;
    }
    // The ceiling must encompass every potential upstream caster including
    // dynamic actors and geometry that can cast from outside the camera view.
    hi[2]=Math.max(hi[2]+f.pancake,f.casterCeiling+h*guard);
    return frozen({lo:frozen(lo),hi:frozen(hi)});
}
export function contains(grid, demand, reserve=0){
    if(!grid||!demand||!finite(reserve)||reserve<0||
        ![grid.lo,grid.hi,demand.lo,demand.hi].every(v=>vec(v,3)))return false;
    for(let i=0;i<3;i++){
        if(!(demand.lo[i]<demand.hi[i]&&grid.lo[i]+reserve<=demand.lo[i]&&grid.hi[i]-reserve>=demand.hi[i]))return false;
    }
    return true;
}
function anchor(f,demand){
    const lo=[],hi=[];
    for(let j=0;j<3;j++){
        const size=j===2?f.depthSpan:f.texel*f.resolution;
        // Match the renderer's even-texel XY lattice and use a stable Z origin.
        const step=j===2?f.texel:2*f.texel;
        const center=Math.round((demand.lo[j]+demand.hi[j])/(2*step))*step;
        lo.push(center-size/2);hi.push(center+size/2);
    }
    return frozen({lo:frozen(lo),hi:frozen(hi)});
}
const ordinary=(reason,refresh=null)=>frozen({mode:'ordinary',reason,refresh});
const checkedRevision = f => [...mark(f.versions,scene),f.catalogVersion,f.filterRevision];
function identity(f){
    return JSON.stringify([f.worldID,f.deviceID,checkedRevision(f),catalogs.get(f.catalog),f.texel,
        f.depthSpan,f.pancake,f.guardTexels,f.filterReach,f.biasReach,f.basis,f.bias,
        f.normalBias,f.fade,f.opacity,f.filterRevision]);
}
function validBasis(b){
    if(!vec(b,9))return false;
    for(let i=0;i<3;i++)for(let j=0;j<=i;j++){
        let d=0;for(let k=0;k<3;k++)d+=b[3*i+k]*b[3*j+k];
        if(Math.abs(d-Number(i===j))>1e-5)return false;
    }
    // Require a right-handed basis.
    return b[0]*(b[4]*b[8]-b[5]*b[7])-b[1]*(b[3]*b[8]-b[5]*b[6])+b[2]*(b[3]*b[7]-b[4]*b[6])>0;
}

// One active map and at most one in-flight replacement. The resource owner
// retains both until submissions referencing them have retired.
export function createSunCache({enabled=false,prewarmTexels=0}={}){
    let resident=null,pending=null,staged=null,latest=null,last=-1,watermark=null,pose=null;
    if(!validVersion(prewarmTexels)||prewarmTexels>512)throw RangeError('Invalid prewarm reserve');
    function invalidate(){
        resident=null;pending=null;staged=null;latest=null;pose=null;
    }
    function miss(reason){invalidate();return ordinary(reason);}
    function evaluate(f){
        if(enabled!==true)return ordinary('disabled');
        if(!validVersion(f?.serial)||f.serial<=last)return miss('stale-frame');
        last=f.serial;
        if(!supported(f)||!sanePose(f))return miss('unsupported-or-transition');
        const current={eye:f.eye.slice(),forward:f.forward.slice()};
        if(pose&&(Math.hypot(...f.eye.map((x,k)=>x-pose.eye[k]))>5 ||
            f.forward.reduce((x,v,k)=>x+v*pose.forward[k],0)<.5)){
            invalidate();pose=current;return ordinary('jump');
        }
        pose=current;
        if(!catalogs.has(f.catalog)||!f.versions||f.catalog.version!==f.catalogVersion||
            !checkedRevision(f).every(validVersion)||!validVersion(f.filterRevision)||
            !validBasis(f.basis)||![f.bias,f.normalBias,f.fade,f.opacity].every(finite)||
            f.opacity<0||f.opacity>1||f.fade<0||f.fade>1)return miss('invalid-certificate');
        const rev=checkedRevision(f);
        if(watermark&&rev.some((v,i)=>v<watermark[i]))return miss('stale-revision');
        watermark=rev;
        if(!f.catalog.immutable.length)return miss('no-static-casters');
        const demand=box(f);
        if(!demand)return miss('invalid-footprint');
        const key=identity(f);
        if(resident?.key!==key)resident=null;
        if(staged?.key===key&&contains(staged.grid,demand))resident=staged;
        staged=null;
        if(pending?.key!==key||!contains(pending?.grid,demand))pending=null;
        latest={key,demand,serial:last,pose:JSON.stringify([f.eye,f.forward,f.corners,f.casterCeiling])};
        const hit=resident!==null&&contains(resident.grid,demand);
        let refresh=null;
        if(!pending&&(!hit||!contains(resident.grid,demand,f.texel*prewarmTexels))){
            const grid=anchor(f,demand);
            if(!contains(grid,demand))return hit?reuse(f,null):ordinary('cannot-cover');
            if(!hit||contains(grid,demand,f.texel*prewarmTexels)){
                pending=refresh=frozen({key,grid,serial:last,immutable:f.catalog.immutable});
            }
        }
        if(!hit)return ordinary(refresh?'refresh':'awaiting-refresh',refresh);
        return reuse(f,refresh);
    }
    function reuse(f,refresh){
        latest.decision=frozen({mode:'reuse',reason:'covered',grid:resident.grid,map:resident.map,
            dynamic:f.catalog.live,serial:last,refresh});
        return latest.decision;
    }
    function publish(ticket,receipt){
        if(!ticket||ticket!==pending)return false;
        pending=null;
        if(!latest||ticket.key!==latest.key||!contains(ticket.grid,latest.demand)||
            receipt?.ticket!==ticket||receipt.complete!==true||receipt.depthValid!==true||
            receipt.allCasters!==true||receipt.validated!==true||receipt.ready!==true||
            !receipt.map||typeof receipt.map!=='object'||resident?.map===receipt.map)return false;
        staged=frozen({key:ticket.key,grid:ticket.grid,map:receipt.map});
        return true;
    }
    function cancel(ticket){
        if(!ticket||ticket!==pending)return false;
        pending=null;return true;
    }
    // Recheck the exact frame snapshot at render submission. No previous
    // decision is authorized after a late camera or resource change.
    function validForSubmission(decision,f){
        if(!decision||decision!==latest?.decision||!resident||decision.mode!=='reuse'||decision.serial!==last||f?.serial!==last||
            decision.map!==resident?.map||decision.grid!==resident?.grid||!latest||
            !supported(f)||!sanePose(f)||!catalogs.has(f.catalog)||!f.versions||!validBasis(f.basis)||
            !checkedRevision(f).every(validVersion)||!validID(f.worldID)||!validID(f.deviceID)||
            ![f.bias,f.normalBias,f.fade,f.opacity,f.texel,f.depthSpan].every(finite)||
            f.catalog.version!==f.catalogVersion||identity(f)!==latest.key||
            !contains(resident.grid,box(f))||
            JSON.stringify([f.eye,f.forward,f.corners,f.casterCeiling])!==latest.pose){
            invalidate();return false;
        }
        return true;
    }
    return frozen({evaluate,invalidate,publish,cancel,validForSubmission});
}
