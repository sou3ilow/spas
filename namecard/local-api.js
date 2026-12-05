import {server} from './browser-store.js';
export {server};
let imageWorker=null,serial=0;
const calls=new Map();
async function record(id){const response=await server('cards/'+id);if(!response.ok)throw Error('名刺を開けません');return response.json();}
function response(value){return new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});}
export async function imageOperation(operation,source,options={}){
  if(!imageWorker){
    imageWorker=new Worker('./image-worker.js');
    imageWorker.onmessage=({data})=>{const call=calls.get(data.id);if(!call)return;calls.delete(data.id);clearTimeout(call.timer);data.error?call.reject(Error(data.error)):call.resolve(data.result||data.q);};
    imageWorker.onerror=()=>{for(const call of calls.values()){clearTimeout(call.timer);call.reject(Error('画像処理を開始できません'));}calls.clear();imageWorker?.terminate();imageWorker=null;};
  }
  const blob=source instanceof Blob?source:await(await fetch(source)).blob();
  const original=await createImageBitmap(blob);const scale=Math.min(1,(operation==='analyze'?800:3200)/Math.max(original.width,original.height));
  const bitmap=scale<1?await createImageBitmap(original,{resizeWidth:Math.max(1,Math.round(original.width*scale)),resizeHeight:Math.max(1,Math.round(original.height*scale))}):original;
  if(bitmap!==original)original.close();
  const id=++serial;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{for(const call of calls.values()){clearTimeout(call.timer);call.reject(Error('画像処理がタイムアウトしました'));}calls.clear();imageWorker?.terminate();imageWorker=null;},60000);
    calls.set(id,{resolve,reject,timer});imageWorker.postMessage({id,operation,bitmap,...options},[bitmap]);
  });
}
async function prepared(image,detected){const q=detected||await imageOperation('analyze',image);if(q.quad?.length!==4)throw Error('名刺の四隅を検出できません。撮り直してください');const result=await imageOperation('prepare',image,{quad:q.quad,quality:q});return {q,...result};}

// Persist only the cropped image produced by the worker.
export async function localRequest(path,options={}){
  let body=options.body?JSON.parse(options.body):null;
  if(path==='analyze'){
    const q=await imageOperation('analyze',body.image);
    if(body.include_crop!==false){const result=await imageOperation('prepare',body.image,{quad:q.quad,quality:q});q.crop=result.image;}
    return response(q);
  }
  if(path==='capture'){
    const result=await prepared(body.image,body.detected);
    body={...body,cropped_image:result.image,quality:result.quality};
    delete body.image;
    delete body.detected;
  }
  const crop=path.match(/^cards\/([a-f0-9-]+)\/sides\/([AB])\/(crop(?:\/preview)?|rotate)$/);
  if(crop){
    const [,id,side,operation]=crop,c=await record(id),s=c.sides.find(s=>s.side===side);
    if(c.version!==body.version)return new Response(JSON.stringify({detail:'別画面で更新されました。開き直してください'}),{status:409});
    const rotating=operation==='rotate';
    const blob=await(await server(`cards/${id}/image/${side}${rotating?'':'?original=true'}`)).blob();
    const result=await imageOperation(rotating?'rotate':'crop',blob,{quad:body.quad,orientation:body.orientation,rotation:rotating?(body.clockwise?90:270):(s.quality.crop_rotation||0),quality:s.quality});
    if(operation==='crop/preview')return fetch(result.image);
    body={...body,rendered_image:result.image,quality:result.quality,orientation:result.orientation};
  }
  if(/^cards\/[a-f0-9-]+$/.test(path)&&options.method==='PUT'&&body.card_orientation){
    const id=path.split('/')[1],c=await record(id);body.image_updates=[];
    for(const s of c.sides){const shape=body.card_orientation[s.side];if(!shape)continue;
      const existing=c.card_orientation[s.side]||(s.quality.height>s.quality.width?'portrait':'landscape');if(shape===existing)continue;
      const blob=await(await server(`cards/${id}/image/${s.side}`)).blob();const result=await imageOperation('normalize',blob,{orientation:shape,quality:s.quality});
      // This normalizes the current crop, so retain rotation relative to the original.
      result.quality.crop_rotation=s.quality.crop_rotation||0;
      body.image_updates.push({side:s.side,image:result.image,quality:result.quality});
    }
  }
  if(path==='import'){
    if(!body||body.format!=='namecard-v1'||!Array.isArray(body.images)||body.images.length<1||body.images.length>2)throw Error('名刺ファイルの形式が不正です');
    for(const item of body.images){
      if(item.cropped_image){const image=item.cropped_image.startsWith('data:')?item.cropped_image:'data:image/jpeg;base64,'+item.cropped_image;const result=await imageOperation('normalize',image,{orientation:body.card?.card_orientation?.[item.side],quality:item.quality||{}});item.cropped_image=result.image;item.quality=result.quality;}
      else{const original=item.image.startsWith('data:')?item.image:'data:image/jpeg;base64,'+item.image;const result=await prepared(original);item.cropped_image=result.image;item.quality=result.quality;}
      delete item.image;
    }
  }
  return server(path,{...options,...(body?{body:JSON.stringify(body)}:{})});
}
