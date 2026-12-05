import {server} from './local-api.js';
let queue=Promise.resolve();const workers=new Map();
export function recognizeSide(id,side,direction){
  const result=queue.catch(()=>{}).then(async()=>{
    const language=direction==='vertical'?'jpn_vert':'jpn+eng';
    let worker=workers.get(language),expired=false,timer;
    const action=(async()=>{
      if(!worker){worker=await Tesseract.createWorker(language,1,{workerPath:'./vendor/tesseract/worker.min.js',corePath:'./vendor/tesseract/tesseract-core-lstm.wasm.js',langPath:'./vendor/tesseract',gzip:false});if(expired){await worker.terminate();throw Error('OCRの起動がタイムアウトしました');}workers.set(language,worker);}
      await worker.setParameters({tessedit_pageseg_mode:direction==='vertical'?'5':'3'});
      const image=await server(`cards/${id}/image/${side}`);
      if(!image.ok)throw Error('OCR対象の画像を開けません');
      const blob=await image.blob();
      const {data}=await worker.recognize(blob);
      if(expired)throw Error('OCRがタイムアウトしました');
      return data;
    })();
    try{return await Promise.race([action,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;workers.delete(language);worker?.terminate().catch(()=>{});reject(Error('OCRがタイムアウトしました。画像は保存済みです'));},90000);})]);}
    finally{clearTimeout(timer);}
  });queue=result;return result;
}
