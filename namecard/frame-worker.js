importScripts('./vendor/opencv.js');
// This OpenCV build is a legacy thenable which resolves to itself.
// Promise.resolve(cv) repeatedly assimilates it and starves the worker.
const ready=new Promise(resolve=>{
  const done=()=>resolve({api:cv});
  if(cv.Mat && cv.calledRun)done();
  else cv.then(done);
});
// Fit a line to each guide edge using contrast measured across it. Samples
// can vote independently, so an occluded section need not form a contour.
function guidedCorners(gray,guide){
 const width=gray.cols,height=gray.rows,pixels=gray.data;
 const left=guide[0][0]*width,right=guide[2][0]*width;
 const top=guide[0][1]*height,bottom=guide[2][1]*height;
 function fit(vertical,expected,start,end,span){
  const middle=(start+end)/2, radius=Math.max(5,Math.round(span*.13));
  let best=null,bestScore=0;
  // Each scanline is shared by all slope/offset candidates. Read and
  // clamp its pixel contrasts once, then accumulate votes by offset.
  const count=radius+1,step=vertical?1:width,limit=vertical?width:height;
  const samples=[];
  for(let i=0;i<31;i++){
   const along=Math.round(start+(end-start)*(.08+.84*i/30));
   if(along<3||along>=(vertical?height:width)-3)continue;
   const contrast=new Int8Array(limit);
   for(let across=3;across<limit-3;across++){
    const index=vertical?along*width+across:across*width+along;
    const delta=pixels[index+3*step]-pixels[index-3*step];
    if(delta>=6)contrast[across]=delta>36?36:delta;
    else if(delta<=-6)contrast[across]=delta< -36?-36:delta;
   }
   samples.push({distance:along-middle,contrast});
  }
  const positive=new Uint16Array(count),negative=new Uint16Array(count);
  const posCount=new Uint8Array(count),negCount=new Uint8Array(count);
  for(let slope=-.24;slope<=.241;slope+=.02){
   positive.fill(0);negative.fill(0);posCount.fill(0);negCount.fill(0);
   for(const {distance,contrast} of samples){
    let across=Math.round(expected-radius+slope*distance);
    for(let j=0;j<count;j++,across+=2){
     const delta=contrast[across];
     if(delta>0){positive[j]+=delta;posCount[j]++;}
     else if(delta<0){negative[j]-=delta;negCount[j]++;}
    }
   }
   for(let j=0;j<count;j++){
    const offset=2*j-radius;
    const strength=Math.max(posCount[j]>=18?positive[j]:0,negCount[j]>=18?negative[j]:0);
    const score=strength*(1-.25*Math.abs(offset)/radius);
    if(score<=bestScore)continue;
    const base=expected+offset-slope*middle;
    // A card edge ends at its corners. A stripe or seam often continues
    // with the same polarity on both sides of the expected card.
    const polarity=positive[j]>=negative[j]?1:-1;
    function continues(endpoint,direction){
     let hits=0;
     for(let k=0;k<5;k++){
      const along=Math.round(endpoint+direction*(end-start)*(.12+.025*k));
      const across=Math.round(base+slope*along);
      const x=vertical?across:along,y=vertical?along:across;
      if(x<3||x>=width-3||y<3||y>=height-3)continue;
      const index=y*width+x;
      // Allow a few pixels of extrapolation error on a slightly tilted fit.
      let found=false;
      for(let shift=-5;shift<=5&&!found;shift++){
       if(across+shift<3||across+shift>=limit-3)continue;
       found=(pixels[index+(shift+3)*step]-pixels[index+(shift-3)*step])*polarity>=6;
      }
      if(found)hits++;
     }
     return hits>=3;
    }
    if(continues(start,-1)&&continues(end,1))continue;
    bestScore=score;best={slope,base};
   }
  }
  return best;
 }
 const l=fit(true,left,top,bottom,right-left),r=fit(true,right,top,bottom,right-left);
 if(!l||!r)return null;
 const t=fit(false,top,left,right,bottom-top),b=fit(false,bottom,left,right,bottom-top);
 if(!t||!b)return null;
 function cross(v,h){
  const x=(v.base+v.slope*h.base)/(1-v.slope*h.slope);
  return [x,h.base+h.slope*x];
 }
 const points=[cross(l,t),cross(r,t),cross(r,b),cross(l,b)];
 return points.every(([x,y])=>x>=2&&y>=2&&x<width-2&&y<height-2)?points:null;
}
self.onmessage=async({data:{id,bitmap,guide}})=>{
 const mats=[];const own=m=>{mats.push(m);return m;};
 try{
 const {api:C}=await ready;const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);bitmap.close();
 const src=own(C.matFromImageData(ctx.getImageData(0,0,canvas.width,canvas.height))),gray=own(new C.Mat());C.cvtColor(src,gray,C.COLOR_RGBA2GRAY);
 const edges=own(new C.Mat()),blur=own(new C.Mat()),kernel=own(C.Mat.ones(3,3,C.CV_8U));
 const guided=guide?guidedCorners(gray,guide):null;
 let best=guided,area=0;
 // If edges do not enclose a card, try the light/dark regions themselves.
 for(const [size,low,high] of [[5,40,120],[5,10,30],[11,5,15],[5,0,0]]){
 if(guided||(!high && best))break;
 C.GaussianBlur(gray,blur,new C.Size(size,size),0);if(high)C.Canny(blur,edges,low,high);
 else C.threshold(blur,edges,0,255,C.THRESH_BINARY|C.THRESH_OTSU);
 C.morphologyEx(edges,edges,C.MORPH_CLOSE,kernel);
 const contours=new C.MatVector(),hierarchy=new C.Mat();
 try{C.findContours(edges,contours,hierarchy,C.RETR_LIST,C.CHAIN_APPROX_SIMPLE);
 for(let i=0;i<contours.size();i++){const c=contours.get(i),poly=new C.Mat();try{
 const a=C.contourArea(c)/(gray.rows*gray.cols);if(a<=.075||a>=.985||a<=area)continue;
 C.approxPolyDP(c,poly,.025*C.arcLength(c,true),true);if(poly.rows!==4||!C.isContourConvex(poly))continue;
 const pts=Array.from({length:4},(_,j)=>[poly.data32S[j*2],poly.data32S[j*2+1]]);
 if(pts.some(([x,y])=>x<2||y<2||x>gray.cols-3||y>gray.rows-3))continue;
 const sums=pts.map(p=>p[0]+p[1]),diffs=pts.map(p=>p[1]-p[0]);
 const quad=[pts[sums.indexOf(Math.min(...sums))],pts[diffs.indexOf(Math.min(...diffs))],pts[sums.indexOf(Math.max(...sums))],pts[diffs.indexOf(Math.max(...diffs))]];
 if(new Set(quad).size!==4)continue;
 if(guide && quad.some(([x,y],j)=>Math.abs(x/gray.cols-guide[j][0])>(guide[2][0]-guide[0][0])*.22 ||
   Math.abs(y/gray.rows-guide[j][1])>(guide[2][1]-guide[0][1])*.22))continue;
 const lens=quad.map((p,j)=>Math.hypot(p[0]-quad[(j+1)%4][0],p[1]-quad[(j+1)%4][1]));
 const w=(lens[0]+lens[2])/2,h=(lens[1]+lens[3])/2,r=Math.max(w,h)/Math.min(w,h);
 if(r>1.2&&r<2.25&&Math.max(lens[0],lens[2])/Math.min(lens[0],lens[2])<2&&Math.max(lens[1],lens[3])/Math.min(lens[1],lens[3])<2){best=quad;area=a;}
 }finally{c.delete();poly.delete();}}
 }finally{contours.delete();hierarchy.delete();}}
 let crop=gray,w=gray.cols,h=gray.rows;
 if(best){w=Math.round(Math.max(...[0,2].map(i=>Math.hypot(best[i][0]-best[(i+1)%4][0],best[i][1]-best[(i+1)%4][1]))));h=Math.round(Math.max(...[1,3].map(i=>Math.hypot(best[i][0]-best[(i+1)%4][0],best[i][1]-best[(i+1)%4][1]))));
 if(w>=h)h=Math.max(1,Math.round(w/1.65));else w=Math.max(1,Math.round(h/1.65));
 const from=own(C.matFromArray(4,1,C.CV_32FC2,best.flat())),to=own(C.matFromArray(4,1,C.CV_32FC2,[0,0,w-1,0,w-1,h-1,0,h-1])),matrix=own(C.getPerspectiveTransform(from,to));crop=own(new C.Mat());C.warpPerspective(gray,crop,matrix,new C.Size(w,h));}
 const signature=m=>{const t=own(new C.Mat());C.resize(m,t,new C.Size(24,16));return Array.from(t.data);};
 const norm=own(new C.Mat()),lap=own(new C.Mat()),mean=own(new C.Mat()),std=own(new C.Mat());C.resize(crop,norm,new C.Size(640,Math.max(100,Math.round(h*640/w))));C.Laplacian(norm,lap,C.CV_64F);C.meanStdDev(lap,mean,std);const sharpness=std.data64F[0]**2,brightness=C.mean(crop)[0];
 const warnings=[];if(!best)warnings.push('名刺の四隅を検出できません');
 if(best && Math.min(w,h)<175)warnings.push('名刺が小さく写っています');
 if(best && sharpness<60)warnings.push('ピントが合っていません');
 if(brightness<55)warnings.push('画面が暗すぎます');
 self.postMessage({id,q:{detected:!!best,ready:!warnings.length,warnings,sharpness,brightness,signature:signature(crop),scene_signature:signature(gray),quad:best?best.map(([x,y])=>[x/gray.cols,y/gray.rows]):[]}});
 }catch(e){self.postMessage({id,error:String(e)});}finally{mats.reverse().forEach(m=>m.delete());}
};
