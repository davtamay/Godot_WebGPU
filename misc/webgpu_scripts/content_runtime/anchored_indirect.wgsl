// The two source rows and argument layouts are Godot's native MultiMesh
// transform-only and indexed-indirect ABI. Preserve the exact input bits.
struct Rows { a:vec4<u32>, b:vec4<u32>, c:vec4<u32> }
struct EyeSet { planes:array<vec4<f32>,12>, config:vec4<f32> }
struct Batch {
    center:vec4<f32>, halfSize:vec4<f32>,
    // x = row count, y = surface count, zw = index counts
    info:vec4<u32>,
}
struct Args { count:u32, instances:u32, first:u32, base:i32, offset:u32 }
@group(0) @binding(0) var<uniform> views:EyeSet;
@group(0) @binding(1) var<uniform> batch:Batch;
@group(0) @binding(2) var<storage,read> source:array<Rows>;
@group(0) @binding(3) var<storage,read_write> destination:array<Rows>;
@group(0) @binding(4) var<storage,read_write> commands:array<Args>;
var<workgroup> prefix:array<u32,64>;

fn accept(row:Rows) -> bool {
    if (views.config.x == 0.0) {return true;}
    let a=bitcast<vec4f>(row.a);
    let b=bitcast<vec4f>(row.b);
    let c=bitcast<vec4f>(row.c);
    let center=vec3f(dot(a,batch.center),dot(b,batch.center),dot(c,batch.center));
    let radius=vec3f(dot(abs(a),batch.halfSize),dot(abs(b),batch.halfSize),dot(abs(c),batch.halfSize));
    for(var e=0u; e<u32(views.config.x); e++){
        var hit=true;
        for(var i=0u;i<6u;i++){
            let p=views.planes[e*6u+i];
            let allowance=views.config.y+4e-6*(abs(p.w)+dot(abs(p.xyz),abs(center)+radius));
            if(dot(p.xyz,center)-p.w > dot(abs(p.xyz),radius)+allowance){
                hit=false; break;
            }
        }
        if(hit){ return true; }
    }
    return false;
}
@compute @workgroup_size(64)
fn compact(@builtin(local_invocation_index) lane:u32) {
    let width=(batch.info.x+63u)/64u;
    let base=lane*width;
    var mask=0u;
    for(var i=0u;i<width && base+i<batch.info.x;i++){
        if(accept(source[base+i])){ mask |= 1u<<i; }
    }
    prefix[lane]=countOneBits(mask);
    workgroupBarrier();
    if(lane==0u){
        var n=0u;
        for(var i=0u;i<64u;i++){
            let c=prefix[i];
            prefix[i]=n;
            n+=c;
        }
        commands[0]=Args(batch.info.z,n,0u,0i,0u);
        if(batch.info.y>1u){ commands[1]=Args(batch.info.w,n,0u,0i,0u); }
    }
    workgroupBarrier();
    var outIndex=prefix[lane];
    for(var i=0u;i<width;i++){
        if((mask & (1u<<i))!=0u){
            destination[outIndex]=source[base+i];
            outIndex+=1u;
        }
    }
}
