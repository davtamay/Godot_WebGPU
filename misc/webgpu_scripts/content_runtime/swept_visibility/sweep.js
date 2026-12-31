// Compare against the last *submitted* eye planes, never the last skipped view.
// Support-function upper bound on every plane's motion over the resident domain.
function godotVisibilitySweep(){
    let previous=null, valid=true;
    const reach=[0,0,0];
    function include(b){
        if(!b.bounded){valid=false;return;}
        const high=[Math.abs(b.cx)+b.ex,Math.abs(b.cy)+b.ey,Math.abs(b.cz)+b.ez];
        for(let i=0;i<3;i++){
            if(!(high[i]>=0&&high[i]<=4096)){valid=false;return;}
            reach[i]=Math.max(reach[i],high[i]+1);
        }
        previous=null;
    }
    function covers(next){
        if(!valid||!previous||next[48]!==1||previous[48]!==1||next[49]<0.5)return false;
        for(let i=0;i<24;i+=4){
            let drift=Math.abs(next[i+3]-previous[i+3]);
            for(let j=0;j<3;j++)drift+=reach[j]*Math.abs(next[i+j]-previous[i+j]);
            if(!(drift<=0.32))return false;
        }
        return true;
    }
    return {include,covers,submitted:p=>{previous=p.slice()}};
}
