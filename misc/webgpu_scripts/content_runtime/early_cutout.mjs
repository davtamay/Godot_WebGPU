// Experimental export transform for the compiler's standard alpha-scissor
// fragment family only. Compile both paths and qualify before deploying.
// An unknown shader layout, unreviewed source or XR context always passes through.
function earlyCutout(source, options={}) {
    if (options?.reviewed!==true || options.immersive!==false || options.enabled!==true ||
        typeof source!=='string' || !source.includes('@fragment') ||
        !source.includes('m_texture_normal') || source.includes('gd_scissor_dx')) return source;
    const nl=source.includes('\r\n')?'\r\n':'\n';
    if(!source.includes('m_alpha_scissor_threshold')){
        // Trimmed modules already branch before lighting. Move only the
        // independent material reads inside the existing survival branch.
        // This exact compiler signature excludes custom and depth-only passes.
        const canonical=`  let v_8 = clamp(bitcast<f32>(v_3.inner[5u].z), -16.0f, 15.9899997711181640625f);
  let v_9 = textureSampleBias(m_texture_albedo, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8);
  let v_10 = v_2.inner[0u];
  let v_11 = (bitcast<vec4<f32>>(v_10).xyz * v_9.xyz);
  let v_12 = dot(textureSampleBias(m_texture_metallic, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8), bitcast<vec4<f32>>(v_2.inner[3u]));
  let v_13 = v_2.inner[4u];
  let v_14 = (v_12 * bitcast<f32>(v_13.y));
  let v_15 = bitcast<f32>(v_13.x);
  let v_16 = (textureSampleBias(m_texture_roughness, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8).y * bitcast<f32>(v_2.inner[2u].y));
  let v_17 = textureSampleBias(m_texture_normal, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8).xyz;
  let v_18 = bitcast<f32>(v_13.z);
  let v_19 = (bitcast<f32>(v_10.w) * v_9.w);
  let v_20 = bitcast<f32>(v_2.inner[1u].x);
  let v_21 = dot(textureSampleBias(m_texture_ambient_occlusion, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, main_loc2_Input, v_8), bitcast<vec4<f32>>(v_2.inner[5u]));
  let v_22 = vec3<f16>(v_5);
  let v_23 = vec3<f16>(v_11);
  let v_24 = f16(v_14);
  let v_25 = f16(v_15);
  let v_26 = f16(v_16);
  let v_27 = f16(v_21);
  let v_28 = f16(bitcast<f32>(v_2.inner[6u].x));
  let v_29 = f16(v_19);
  let v_30 = f16(v_18);
  let v_31 = vec3<f16>(v_7);
  let v_32 = f16(v_20);
  let v_33 = normalize(v_31);
  _ = (v_29 < v_32);
  let v_34 = !((v_29 < v_32));
  var v_35 : vec4<f32>;
  if (v_34) {`;
        const key=canonical.replaceAll('\n',nl);
        if (!source.includes(key) || source.indexOf(key)!==source.lastIndexOf(key) ||
            (source.match(/\bdiscard\s*;/g)||[]).length!==1 ||
            !source.includes('if (!(v_34)) {'+nl+'    discard;'+nl+'    return;'+nl+'  }')) return source;
        const lines=canonical.split('\n'), rec=i=>lines[i+1];
        const grad=s=> '  '+s.replace('textureSampleBias(', 'textureSampleGrad(')
            .replace('main_loc2_Input, v_8)','main_loc2_Input, gd_scissor_dx, gd_scissor_dy)');
        const optimized=[
            rec(-1),rec(0),rec(1),
            '  let gd_scissor_scale = exp2(v_8);',
            '  let gd_scissor_dx = dpdx(main_loc2_Input) * gd_scissor_scale;',
            '  let gd_scissor_dy = dpdy(main_loc2_Input) * gd_scissor_scale;',
            ...[10,11,20,23,25,26,27,28].map(rec),
            ...[2,3,4,5,6,7,8,9,12,13,14,15,16,17,18,19,21,22,24].map(i=>grad(rec(i))),
        ];
        return source.replace(key,optimized.join(nl));
    }
    const lines=source.split(nl);
    const unique=pred=>{
        const i=lines.findIndex(pred);
        return i>=0 && !lines.some((s,j)=>j>i&&pred(s))?i:-1;
    };
    const entry=unique(x=>x.trim()==='m_base_uv = uv_interp;');
    if(entry<0 || !source.includes('@fragment') || (source.match(/\bdiscard\s*;/g)||[]).length!==1)return source;
    const body=lines.slice(entry,entry+16).map(x=>x.trim());
    const sampler='SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT';
    const bias=body[1]?.match(/^m_albedo_tex = textureSampleBias\(m_texture_albedo, SAMPLER_LINEAR_WITH_MIPMAPS_REPEAT, m_base_uv, (v_\d+\.tint_symbol\[5u\]\.z)\);$/)?.[1];
    const a=body[11]?.match(/^let (v_\d+) = \(material\.m_albedo\.w \* m_albedo_tex\.w\);$/)?.[1];
    if (!bias || !a || !source.includes('alpha_highp = 1.0f;') ||
        (source.match(/^\s*alpha_highp\s*=/gm)||[]).length!==2 ||
        (source.match(/^\s*alpha_scissor_threshold_highp\s*=/gm)||[]).length!==2) return source;
    const sample=name=>'textureSampleBias(m_texture_'+name+', '+sampler+', m_base_uv, '+bias+')';
    const block=[
        'albedo_highp = (material.m_albedo.xyz * m_albedo_tex.xyz);',
        'm_metallic_tex = dot('+sample('metallic')+', material.m_metallic_texture_channel);',
        'metallic_highp = (m_metallic_tex * material.m_metallic);',
        'specular_highp = material.m_specular;',
        'm_roughness_texture_channel = vec4<f32>(0.0f, 1.0f, 0.0f, 0.0f);',
        'm_roughness_tex = dot('+sample('roughness')+', m_roughness_texture_channel);',
        'roughness_highp = (m_roughness_tex * material.m_roughness);',
        'normal_map_highp = '+sample('normal')+'.xyz;',
        'normal_map_depth_highp = material.m_normal_scale;',
        'let '+a+' = (material.m_albedo.w * m_albedo_tex.w);',
        'alpha_highp = (alpha_highp * '+a+');',
        'alpha_scissor_threshold_highp = material.m_alpha_scissor_threshold;',
        'ao_highp = dot('+sample('ambient_occlusion')+', material.m_ao_texture_channel);',
        'ao_light_affect_highp = material.m_ao_light_affect;',
    ];
    if (!block.every((s,i)=>body[i+2]===s))return source;
    const end=unique(x=>x.trim()==='if ((alpha < alpha_scissor_threshold)) {');
    if (end!==entry+44 || end+3>=lines.length || lines[end+1].trim()!=='discard;' || lines[end+2].trim()!=='return;' ||
        lines[end+3].trim()!=='}' || lines[entry+34].trim()!=='alpha = f16(alpha_highp);' ||
        lines[entry+42].trim()!=='alpha_scissor_threshold = f16(alpha_scissor_threshold_highp);')return source;
    const early=[
        'let gd_scissor_scale = exp2(clamp('+bias+', -16.0f, 15.99f));',
        'let gd_scissor_dx = dpdx(m_base_uv) * gd_scissor_scale;',
        'let gd_scissor_dy = dpdy(m_base_uv) * gd_scissor_scale;',
        ...block.slice(9,12),
        // The renderer converts to half after material evaluation. Moving the
        // comparison at full precision would change edge coverage near 0.37.
        'if (f16(alpha_highp) < f16(alpha_scissor_threshold_highp)) {',
        '  discard;',
        '  return;',
        '}',
        ...block.slice(0,9),...block.slice(12),
    ];
    const after=early.map(s=>'  '+s.replace('textureSampleBias(', 'textureSampleGrad(').replace('m_base_uv, '+bias+')','m_base_uv, gd_scissor_dx, gd_scissor_dy)'));
    // Preserve the engine's authoritative original discard for all survivors.
    // All side effects and writes prior to the material block are unchanged.
    lines.splice(entry+2,14,...after);
    return lines.join(nl);
}
export {earlyCutout};
