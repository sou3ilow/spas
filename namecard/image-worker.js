// Reuse the existing detector and its correctly initialized OpenCV runtime.
importScripts('./frame-worker.js');
const detectMessage=self.onmessage;
function dimensions(width,height,shape){
  const long=Math.max(width,height),short=Math.max(1,Math.round(long/1.65));
  return shape==='portrait'?[short,long]:[long,short];
}
function checkQuad(points){
  if(!Array.isArray(points)||points.length!==4||points.some(p=>!Array.isArray(p)||p.length!==2||p.some(v=>!Number.isFinite(v)||v<0||v>1)))throw Error('四隅を指定してください');
  const cross=points.map((a,i)=>{const b=points[(i+1)%4],c=points[(i+2)%4];return (b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0]);});
  const area=points.reduce((sum,p,i)=>sum+p[0]*points[(i+1)%4][1]-p[1]*points[(i+1)%4][0],0)/2;
  if(area<.005||cross.some(v=>v<=0))throw Error('四隅を左上から時計回りに、交差しないように指定してください');
}
async function encoded(canvas){
  const bytes=new Uint8Array(await(await canvas.convertToBlob({type:'image/jpeg',quality:.92})).arrayBuffer());
  let binary='';for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
  return 'data:image/jpeg;base64,'+btoa(binary);
}
self.onmessage=async event=>{
  const {id,operation,bitmap,quad,orientation,rotation=0,quality={}}=event.data;
  if(operation==='analyze'){await detectMessage(event);return;}
  const mats=[],own=m=>{mats.push(m);return m;};
  try{
    const {api:C}=await ready;
    const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),ctx=canvas.getContext('2d');
    ctx.drawImage(bitmap,0,0);bitmap.close();
    const source=own(C.matFromImageData(ctx.getImageData(0,0,canvas.width,canvas.height)));
    let output=source;
    if(operation==='rotate'){
      output=own(new C.Mat());C.rotate(source,output,rotation===90?C.ROTATE_90_CLOCKWISE:C.ROTATE_90_COUNTERCLOCKWISE);
    }else{
      const points=quad?.length?quad:[[0,0],[1,0],[1,1],[0,1]];checkQuad(points);
      const edges=points.map((p,i)=>Math.hypot((p[0]-points[(i+1)%4][0])*canvas.width,(p[1]-points[(i+1)%4][1])*canvas.height));
      const w=Math.round(Math.max(edges[0],edges[2])),h=Math.round(Math.max(edges[1],edges[3]));
      const detectedShape=w>=h?'landscape':'portrait';
      const beforeRotation=orientation && rotation%180?(orientation==='portrait'?'landscape':'portrait'):(orientation||detectedShape);
      let [width,height]=dimensions(w,h,beforeRotation);
      const scale=Math.min(1,2400/Math.max(width,height));width=Math.max(1,Math.round(width*scale));height=Math.max(1,Math.round(height*scale));
      const from=own(C.matFromArray(4,1,C.CV_32FC2,points.flatMap(([x,y])=>[x*(canvas.width-1),y*(canvas.height-1)])));
      const to=own(C.matFromArray(4,1,C.CV_32FC2,[0,0,width-1,0,width-1,height-1,0,height-1]));
      const matrix=own(C.getPerspectiveTransform(from,to));output=own(new C.Mat());
      C.warpPerspective(source,output,matrix,new C.Size(width,height),C.INTER_CUBIC,C.BORDER_REPLICATE);
      if(rotation){const rotated=own(new C.Mat());C.rotate(output,rotated,rotation===90?C.ROTATE_90_CLOCKWISE:rotation===180?C.ROTATE_180:C.ROTATE_90_COUNTERCLOCKWISE);output=rotated;}
    }
    const result=new OffscreenCanvas(output.cols,output.rows);
    result.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(output.data),output.cols,output.rows),0,0);
    const q={...quality,width:output.cols,height:output.rows};
    if(quad?.length){q.quad=quad;if(operation==='crop')q.manual_quad=quad;}
    if(operation==='rotate')q.crop_rotation=((quality.crop_rotation||0)+rotation+360)%360;
    else q.crop_rotation=rotation;
    self.postMessage({id,result:{image:await encoded(result),quality:q,orientation:output.rows>output.cols?'portrait':'landscape'}});
  }catch(e){self.postMessage({id,error:e.message||String(e)});}
  finally{try{bitmap?.close();}catch{}mats.reverse().forEach(m=>m.delete());}
};
