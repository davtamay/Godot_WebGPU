// Offline specialization for immutable StandardMaterial3D alpha-tested surfaces.
// The caller must prove all material sets for this family have identical views,
// mip, sampler, UVs and bias for the ARM channels throughout their lifetime.
function armModule(src) {
  if (typeof src!=='string' || src.includes('gd_arm_texel') ||
      !src.includes('@fragment') || !src.includes('discard;')) return src;
  const lines=src.split('\n');
  const args='SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8';
  const tex=name=>'textureSampleBias(m_texture_'+name+', '+args+')';
  const expected=[
    'let v_12 = dot('+tex('metallic')+', bitcast<vec4<f32>>(v_2.inner[3u]));',
    'let v_13 = v_2.inner[4u];',
    'let v_14 = (v_12 * bitcast<f32>(v_13.y));',
    'let v_15 = bitcast<f32>(v_13.x);',
    'let v_16 = ('+tex('roughness')+'.y * bitcast<f32>(v_2.inner[2u].y));',
    'let v_17 = '+tex('normal')+'.xyz;',
    'let v_18 = bitcast<f32>(v_13.z);',
    'let v_19 = (bitcast<f32>(v_10.w) * v_9.w);',
    'let v_20 = bitcast<f32>(v_2.inner[1u].x);',
    'let v_21 = dot('+tex('ambient_occlusion')+', bitcast<vec4<f32>>(v_2.inner[5u]));',
  ];
  const start=lines.findIndex(s=>s.trim()===expected[0]);
  if (start<3 || lines[start-3].trim()!=='let v_9 = '+tex('albedo')+';' ||
      !expected.every((s,i)=>lines[start+i]?.trim()===s))return src;
  for(const [binding,name] of [[2,'metallic'],[3,'roughness'],[5,'ambient_occlusion']]){
    if(!src.includes('@group(3u) @binding('+binding+'u) var m_texture_'+name+' : texture_2d<f32>;')||
        src.split('m_texture_'+name).length!==3)return src;
  }
  for(const [i,name] of [[0,'metallic'],[4,'roughness'],[9,'ambient_occlusion']])
    lines[start+i]=lines[start+i].replace(tex(name),'gd_arm_texel');
  lines.splice(start,0,'  let gd_arm_texel = '+tex('metallic')+';'+(src.includes('\r\n')?'\r':''));
  return lines.join('\n');
}
function shareArmReads(text, options={}) {
  if (typeof text!=='string'||options?.enabled!==true || options.immersive!==false ||
      options.immutable!==true || options.allViewsIdentical!==true)return text;
  const parts=text.split('\n');
  if (parts.length!==3 && !(parts.length===4&&parts[3]===''))return text;
  try{
    const [head,base,trim]=parts.slice(0,3).map(s=>JSON.parse(s));
    if(head.version!==1||!head.features.includes('shader-f16')||
        ![base.modules,trim.modules,base.pipelines,trim.pipelines].every(Array.isArray)||
        trim.pipelines.length!==base.pipelines.length)return text;
    const yes=new Set(), no=new Set();
    for(const [i,p] of trim.pipelines.entries()){
      if(!p)continue;
      for(const [stage,mod] of Object.entries(p)){
        const m=mod?.m;
        if(!Number.isInteger(m)||typeof trim.modules[m]!=='string')return text;
        const x=base.pipelines[i], original=base.modules[x.desc.fragment?.module?.m];
        if(stage==='fragment'&&mod.entryPoint==='main'&&x.kind==='render'&&
            original?.includes('m_alpha_scissor_threshold')&&original.includes('m_texture_ambient_occlusion'))yes.add(m);
        else no.add(m);
      }
    }
    let changed=0;
    for(const m of yes){
      if(no.has(m))continue;
      const src=trim.modules[m], dst=armModule(src);
      if(src!==dst){ trim.modules[m]=dst; changed++; }
    }
    if(!changed)return text;
    parts[2]=JSON.stringify(trim)+(parts[2].endsWith('\r')?'\r':'');
    return parts.join('\n');
  }catch{return text;}
}
export {shareArmReads};
