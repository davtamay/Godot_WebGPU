import assert from 'node:assert/strict';
import {preparedGroup} from './prepared_group.mjs';
const ok={name:'3',issued:42,rows:42,hit(){},ready:true};
const stats={active:0,fail:0,complete:111};
const live=x=>!x.aborted;
const check=(slot,other,verified=true,s=stats)=>preparedGroup('3',42,slot,other,live,verified,s);
assert(check(ok,null));
assert(check(null,ok));
assert(!check(ok,null,false));
assert(!check(ok,null,true,{...stats,active:1}));
assert(!check(ok,null,true,{...stats,fail:1}));
assert(!check(null,null));
for (const patch of [{name:'2'},{ready:false},{aborted:true},{rows:41},{issued:41},{hit:null}]) {
 const bad={...ok,...patch};
 assert(!check(bad,null));assert(!check(null,bad));
}
assert(!preparedGroup('3',0,ok,null,live,true,stats));
assert(!preparedGroup('3',42,ok,null,()=>false,true,stats));
console.log('PASS current and retained groups, wrong owner/rows/issued, in-flight work, failure and cancellation');
