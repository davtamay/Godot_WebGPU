import './mobile.js'
// Attach before creating the renderer's textures. No shader compilation occurs
// until the first valid opt-in ticket for a supported target.
export function attachGodotLighting(wgsl){
 if(!globalThis.GPUDevice||globalThis.godotScreenLightingAttached||typeof wgsl!=='string'||!wgsl.trim())return null
 const host=globalThis
 const binding=MobileScreenLight.attach({wgsl,frame(){
  const data=host.godotScreenLightingTicket
  host.godotScreenLightingTicket=null
  if(!host.godotScreenLightingAttached||host.__godotXRSession||typeof data!=='string'||data.length>8192)return null
  return JSON.parse(data)
 }})
 host.godotScreenLightingAttached=true
 let closed=false
 return {report:binding.report,dispose(){
  if(closed)return
  closed=true;host.godotScreenLightingTicket=null;host.godotScreenLightingAttached=false
  binding.dispose()
 }}
}
