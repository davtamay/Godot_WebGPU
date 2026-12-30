// Export-only experiment. The Godot runtime indexes original shader strings.
// Rewrite only reviewed, fully specialized fragment modules in the third line.
// The host must publish the new pack hash to every dependent group manifest.
import {earlyCutout} from './early_cutout.mjs';
export function cutoutPack(text,options={}) {
    if (options?.enabled!==true || options.immersive!==false || options.reviewed!==true ||
        typeof text!=='string') return text;
    try {
        const parts=text.split('\n');
        if (parts.length!==3 && !(parts.length===4&&parts[3]==='')) return text;
        const [header,base,trim]=parts.slice(0,3).map(s=>JSON.parse(s));
        if (header.version!==1 || !header.features.includes('shader-f16') ||
            !Array.isArray(base.modules)||!Array.isArray(trim.modules)||
            !Array.isArray(base.pipelines)||!Array.isArray(trim.pipelines)||
            trim.pipelines.length!==base.pipelines.length) return text;
        const reviewed=new Set(), pass=new Set(), block=new Set();
        for(let i=0;i<base.modules.length;i++){
            const s=base.modules[i];
            if(typeof s!=='string')return text;
            if(s.includes('m_alpha_scissor_threshold')&&earlyCutout(s,options)!==s)reviewed.add(i);
        }
        for(let i=0;i<base.pipelines.length;i++){
            const p=trim.pipelines[i];
            if(!p)continue;
            const b=base.pipelines[i];
            for (const [stage,d] of Object.entries(p)) {
                if(!d)continue;
                const m=d.m;
                if(!Number.isInteger(m)||typeof trim.modules[m]!=='string')return text;
                if(stage==='fragment' && b.kind==='render' && d.entryPoint==='main' &&
                    reviewed.has(b.desc.fragment?.module?.m))pass.add(m);
                else block.add(m);
            }
        }
        let changed=0;
        for(const i of pass){
            if (block.has(i))continue;
            const s=trim.modules[i];
            if(s.includes('m_alpha_scissor_threshold'))continue;
            const t=earlyCutout(s,options);
            if(t!==s){trim.modules[i]=t;changed++;}
        }
        if(!changed)return text;
        parts[2]=JSON.stringify(trim)+(parts[2].endsWith('\r')?'\r':'');
        return parts.join('\n');
    } catch {return text;}
}
