import './shadow-reuse.js'
// Optional dedicated page bridge for the companion Godot ticket in overrides.py.
// Never populate staticDraw from counts alone in production. Use a pinned mesh
// registry and immutable geometry/material revision from your renderer.
export function attachCertifiedShadow({revision,staticDraw,accept,budgetBytes,settle=4}){
 if(!globalThis.GPUDevice||typeof revision!=='function'||typeof staticDraw!=='function'||
    typeof accept!=='function'||!Number.isSafeInteger(budgetBytes)||budgetBytes<=0||globalThis.shadow656Enabled)
  return null
 const cache=ShadowReuse.createAtlasReuse({
  budgetBytes,settle,staticDraw,
  certificate(t){
   const ticket=globalThis.shadow656Ticket
   if(typeof ticket!=='string'||!globalThis.shadow656Enabled||!accept(t))return null
   const [n,cam]=ticket.split('|'),tick=Number(n),asset=revision()
   if(!Number.isSafeInteger(tick)||!cam||typeof asset!=='string'||!asset)return null
   return {staticScene:true,tick,key:JSON.stringify([asset,cam]),asset}
  }
 })
 const detach=ShadowReuse.attachAtlasReuse(cache,accept)
 globalThis.shadow656Enabled=true
 return {stats:cache.stats,dispose(){
  globalThis.shadow656Enabled=false;globalThis.shadow656Ticket=null;detach()
 }}
}
