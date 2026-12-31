const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const f=JSON.parse(fs.readFileSync(0,'utf8'));
const original=Buffer.from(f.raw,'base64');
const inputs=Buffer.from(f.adjusted,'base64');
for(const bulk of [false,true]){
 const provider=vm.runInThisContext((bulk?f.bulk:f.source)+'\ngodotNativePrefix();');
 let rows=[];
 if(bulk){
  const corrupt=Buffer.from(original);
  corrupt[30]^=1;
  assert.equal(provider.stage(corrupt),null);
  assert.equal(provider.stage(null),null);
  const page=Buffer.from(provider.stage(original));
  assert.equal(original.toString('base64'),f.raw);
  assert.equal(page.toString('base64'),f.out);
  for(let i=0;i<9;i++){
   if(i===4)continue;
   const at=original.indexOf(page.subarray(24+i*48,24+(i+1)*48));
   assert(at>=24&&(at-24)%48===0);
   rows.push((at-24)/48);
  }
 }else{
  const data=Buffer.from(provider.prepare(f.adjusted,...f.box));
  rows=f.order;
  for(let i=0;i<rows.length;i++)assert(inputs.subarray(48*rows[i],48*(rows[i]+1)).equals(data.subarray(48*i,48*(i+1))));
 }
 assert(rows.indexOf(0)<rows.indexOf(1));
 assert.equal(provider.stats.rows,rows.length);
 for(const bad of ['bad','[]','{}','null',JSON.stringify(Array(24).fill(0))])assert.equal(provider.run(bad,1),'');
 let count=rows.length;
 for(let i=0;i<300;i++){
  const axis=i%3,sign=(i&1)?1:-1,d=(i%53)-15;
  const p=[1,0,0,99,-1,0,0,99,0,1,0,99,0,-1,0,99,0,0,1,99,0,0,-1,99];
  p[axis*8+(sign===1?3:7)]=d;
  const delta=JSON.parse(provider.run(JSON.stringify(p),1));
  if(delta.length){
   assert.equal(delta.length,2);assert.equal(delta[0],0);
   count=delta[1]===-1?rows.length:delta[1];
  }
  let required=1;
  for(let j=0;j<rows.length;j++){
   const v=inputs.readFloatLE(48*rows[j]+axis*16+12);
   if(sign*v-f.box[axis+3]<=d+.405)required=j+1;
  }
  assert.equal(count,required);
 }
 assert(provider.stats.changes>0);
 provider.reset();
 assert.equal(provider.stats.fallbacks,1);
 console.log("PASS",bulk?'compiled page':'generic rows',provider.stats.frames,'views');
}
