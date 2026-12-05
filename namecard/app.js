import {exportArchive} from './archive.mjs';
import {localRequest,server} from './local-api.js';
import {recognizeSide} from './local-ocr.js';
import {initSettings} from './settings.js';
import {CaptureState,difference} from './capture-state.mjs';
const $=id=>document.getElementById(id);
document.querySelector('.filter-slot').append($('tag-filter'),$('single-only').closest('label'));
const libraryControls=document.createElement('div');libraryControls.className='library-controls';
const searchRow=document.querySelector('#library .search-row'),libraryOptions=document.querySelector('.library-options');
searchRow.before(libraryControls);libraryControls.append(searchRow,libraryOptions);
libraryControls.after(document.querySelector('.library-toolbar'));

const cameraSettings=document.createElement('div');cameraSettings.className='camera-settings';
cameraSettings.append($('guide-orientation'),$('mirror-preview'));
$('capture-options').append(cameraSettings);
document.addEventListener('keydown',event=>{
  if((event.ctrlKey||event.metaKey)&&event.key==='Enter'&&$('editor').open){
    event.preventDefault();$('edit-form').requestSubmit();
  }
});
for(const button of document.querySelectorAll('.app-menu button'))button.addEventListener('click',()=>{document.querySelector('.app-menu').open=false;});

import {labels,normalizeTags} from './fields.js';
const statusLabels={awaiting_back:'裏面待ち',pending:'読み取り待ち',queued:'読み取り待ち',processing:'読み取り中',review:'要確認',verified:'確認済み',error:'処理失敗'};
let stream=null, running=false, busy=false, currentId=null;
let state=new CaptureState(), loopTimer=null, toastTimer=null, editorRecord=null, imageUrls=[], offset=0;
let aiImageOnly=false, aiConfigured=false;
let analyzing=false, skipRequested=false, undoRequested=false;
let lastCapture=null;
try{lastCapture=JSON.parse(localStorage.getItem('namecard-last-capture')||'null');}catch{}
let pendingRequest=null, currentTab='library', readingPending=false, libraryLoading=false;
const hash=new URLSearchParams(location.hash.slice(1));
if(hash.has('key'))history.replaceState(null,'',location.pathname+location.search);
sessionStorage.removeItem('namecard-token');
function toast(message,error=false){if(running && currentTab==='scan'){if(error){captureStatus('error');quality(message);}return;}$('toast').textContent=message;$('toast').classList.toggle('error',error);$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,error?9000:4500);}
async function api(path,options={}){
  let response;
  try{response=await localRequest(path,{...options,headers:{...(options.body?{'Content-Type':'application/json'}:{}),...options.headers}});}
  catch(error){throw new Error(error.message||'端末内の処理に失敗しました');}
  if(!response.ok){let msg;try{const j=await response.json();msg=typeof j.detail==='string'?j.detail:'入力内容を確認してください';}catch{msg='通信に失敗しました';}const error=new Error(msg);error.status=response.status;throw error;}
  return response;
}
const json=async(path,options)=>(await api(path,options)).json();
const post=(path,body={})=>json(path,{method:'POST',body:JSON.stringify(body)});
const requestId=()=>crypto.randomUUID?.() || '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,c=>(Number(c)^crypto.getRandomValues(new Uint8Array(1))[0]&15>>Number(c)/4).toString(16));
async function setStoredImage(image,id,side){
  const result=await server('cards/'+id+'/image/'+side);
  if(!result.ok)return;
  const reader=new FileReader();
  reader.onload=()=>{image.src=reader.result;};
  reader.readAsDataURL(await result.blob());
}
function instruction(text){$('instruction').textContent=text;fitPreview();}
function quality(text){$('quality').textContent=text;fitPreview();}
function progress(value){$('stability').style.width=value+'%';}
function captureStatus(mode){
  $('capture-status').dataset.state=mode;$('viewfinder').dataset.state=mode;
  const face=$('single').checked?'片面':state.phase==='back'?'裏':'表';
  $('capture-badge').textContent={waiting:face+' · 未保存',ready:face+' · 撮影OK',saving:face+' · 保存中…',saved:'✓ 保存済み',blocked:'次の撮影待ち',error:'保存できませんでした'}[mode];
}
function fitPreview(){
  if(currentTab!=='scan')return;
  const v=$('video'),stage=$('camera-stage'),view=$('viewfinder');
  const ratio=running && v.videoWidth && v.videoHeight ? v.videoWidth/v.videoHeight : 16/9;
  const viewport=window.visualViewport?.height||window.innerHeight;
  const footer=$('camera-actions').getBoundingClientRect().height+(window.innerWidth<=739?190:70);
  const availableHeight=Math.max(160,viewport-(stage.getBoundingClientRect().top+window.scrollY)-footer);
  const width=Math.min(stage.clientWidth-6,availableHeight*ratio);
  if(width>0){view.style.width=width+'px';view.style.height=(width/ratio)+'px';view.style.aspectRatio=String(ratio);}
}
let manualMirror=null;
function updateMirror(){
  const video=$('video');
  if(!video.videoWidth || !video.videoHeight)return;
  const mirrored=manualMirror ?? (video.videoWidth>=video.videoHeight);
  $('viewfinder').dataset.mirrored=String(mirrored);
  $('mirror-preview').setAttribute('aria-pressed',String(mirrored));
}
$('video').addEventListener('resize',()=>{updateMirror();fitPreview();});
window.addEventListener('resize',fitPreview);
window.visualViewport?.addEventListener('resize',fitPreview);
async function connect(){
  try{await loadCards();
    const saved=localStorage.getItem('namecard-pending');
    if(saved){try{const c=await json('cards/'+saved);if(c.status==='awaiting_back')await resume(c);else localStorage.removeItem('namecard-pending');}catch{localStorage.removeItem('namecard-pending');}}
  }catch(e){toast(e.message,true);}
}
async function refreshStatus(){
  const s=await json('status');aiImageOnly=!!s.ai_image_only;aiConfigured=!!s.configured;$('engine').textContent=s.engine;
  readingPending=(s.counts.queued||0)+(s.counts.processing||0)>0;
  $('count').textContent=s.card_count;
  const filter=$('tag-filter'),selected=filter.value;
  filter.replaceChildren(new Option('すべてのタグ',''),...s.tags.map(tag=>new Option(tag,tag)));
  if(s.tags.includes(selected))filter.value=selected;
  const summaries=[`読み取り中 ${s.reading_side_count}面`,`名刺 ${s.card_count}枚`];
  $('library-status').replaceChildren(...summaries.map(text=>{const el=document.createElement('span');el.textContent=text;return el;}));

  $('api-settings').textContent=s.configured?'AI設定［済］':'AI設定［未］';
}
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=async()=>{
  currentTab=b.dataset.tab;
  for(const el of document.querySelectorAll('.tab'))el.hidden=el.id!==currentTab;
  for(const el of document.querySelectorAll('[data-tab]'))el.classList.toggle('active',el===b);
  if(currentTab!=='scan')stopCamera();else fitPreview();
  try{if(currentTab==='library')await loadCards();}catch(e){toast(e.message,true);}
};
let cycleStep=0, cycleAngle=0;
function updateCycle(){
  const step=state.phase==='front'?0:state.phase==='next'?3:state.backReady?2:1;
  if(step!==cycleStep){cycleAngle+=((step-cycleStep+4)%4)*90;cycleStep=step;}
  $('cycle-orbit').style.transform=`rotate(${cycleAngle}deg)`;
  $('capture-cycle').setAttribute('aria-label',['表の撮影待ち','表保存済み・取り除き待ち','裏の撮影待ち','裏完了・次の名刺待ち'][step]);
  document.querySelectorAll('.cycle-step').forEach((el,i)=>el.classList.toggle('current',i===step));
  $('capture-cycle').hidden=!running;
  $('capture-status').hidden=!running;
}
function updateControls(){
  updateCycle();
  $('undo-capture').hidden=!lastCapture;
  $('undo-capture').disabled=undoRequested || skipRequested || (busy && !analyzing);
  $('undo-capture').textContent=undoRequested?'取り消し中…':'直前の'+(lastCapture?.side==='B'?'裏':'表')+'の撮影を取り消す';
  $('back-wait').hidden=!(running && state.phase==='back' && !state.backDetected);
  $('back-wait-message').textContent=state.backReady?'裏をカメラに向けてください':state.previousEmpty?'名刺がないことを確認中…':'一度、名刺を画面の外へ';
  $('capture-complete').hidden=!(running && state.phase==='next');
  $('single').disabled=busy || state.phase==='back';
  $('skip').hidden=state.phase!=='back';$('next').hidden=state.phase!=='next';$('next').disabled=busy;
  $('pending').hidden=state.phase!=='back';$('manual').disabled=!running || busy || state.phase==='next' || (state.phase==='back' && !state.backReady && !pendingRequest);
  $('upload').disabled=busy || state.phase==='next';$('skip').disabled=undoRequested || skipRequested || (busy && !analyzing);
  $('skip').textContent=skipRequested?'スキップ中…':'裏をスキップ';
  $('manual').hidden=!running || state.phase==='next';
  $('mirror-preview').hidden=!running;
  $('guide-orientation').hidden=!running;
  fitPreview();
}
function resetCapture(){currentId=null;if(state.phase==='next')state.nextCard();else state.reset();pendingRequest=null;localStorage.removeItem('namecard-pending');captureStatus('waiting');instruction('次の名刺の表を置いてください');quality('名刺の四隅を画面に収めてください');progress(0);updateControls();}
$('next').onclick=()=>{if(!busy)resetCapture();};
$('single').onchange=()=>{state.pause();captureStatus(state.phase==='next'?'saved':'waiting');updateControls();};
function snapshot(maxDimension=1920,jpegQuality=.94){const v=$('video');if(!v.videoWidth)return null;const c=document.createElement('canvas');const scale=Math.min(1,maxDimension/Math.max(v.videoWidth,v.videoHeight));c.width=Math.round(v.videoWidth*scale);c.height=Math.round(v.videoHeight*scale);c.getContext('2d').drawImage(v,0,0,c.width,c.height);return c.toDataURL('image/jpeg',jpegQuality);}
let portraitGuide=false;
function guideQuad(){
  const video=$('video'),frameRatio=video.videoWidth/video.videoHeight;
  const ratio=portraitGuide?1/1.65:1.65;
  const width=Math.min(.76,.76*ratio/frameRatio),height=width*frameRatio/ratio;
  const x=(1-width)/2,y=(1-height)/2;
  return [[x,y],[1-x,y],[1-x,1-y],[x,1-y]];
}
function drawQuad(q){
  const c=$('overlay'),v=$('video');c.width=c.clientWidth;c.height=c.clientHeight;
  const ctx=c.getContext('2d');
  const scale=Math.min(c.width/v.videoWidth,c.height/v.videoHeight),w=v.videoWidth*scale,h=v.videoHeight*scale,x=(c.width-w)/2,y=(c.height-h)/2;
  function outline(points,color,dash){
    ctx.beginPath();points.forEach(([px,py],i)=>i?ctx.lineTo(x+px*w,y+py*h):ctx.moveTo(x+px*w,y+py*h));
    ctx.closePath();ctx.strokeStyle=color;ctx.setLineDash(dash);ctx.lineWidth=2;ctx.stroke();
  }
  if(state.phase==='front'||(state.phase==='back'&&state.backReady)){
    ctx.shadowColor='#222';ctx.shadowBlur=2;
    outline(guideQuad(),'white',[7,5]);
  }
  if(q.quad?.length)outline(q.quad,q.ready?'#65b9f2':'#edb86a',[]);
}
$('guide-orientation').onclick=()=>{
  portraitGuide=!portraitGuide;
  $('guide-orientation').textContent=portraitGuide?'枠：縦':'枠：横';
  drawQuad({});
};
async function startCamera(){
  if(!window.isSecureContext || !navigator.mediaDevices?.getUserMedia){toast('カメラは HTTPSのページから開いてください。カメラ許可も確認してください',true);return;}
  try{stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}}});
    $('video').srcObject=stream;await $('video').play();updateMirror();running=true;$('start').hidden=true;$('stop').hidden=false;$('camera-placeholder').hidden=true;state.pause();captureStatus(state.phase==='next'?'saved':'waiting');updateControls();fitPreview();loop();
  }catch(e){stopCamera();toast('カメラを開始できません。カメラ許可と他のアプリでの使用を確認してください: '+e.message,true);}
}
function stopCamera(){running=false;state.pause();clearTimeout(loopTimer);stream?.getTracks().forEach(t=>t.stop());stream=null;$('video').srcObject=null;$('start').hidden=false;$('stop').hidden=true;$('camera-placeholder').hidden=false;updateControls();}
$('start').onclick=startCamera;$('stop').onclick=stopCamera;
$('mirror-preview').onclick=()=>{
  manualMirror=$('viewfinder').dataset.mirrored!=='true';
  updateMirror();
};
let frameWorker=null, frameSerial=0;
function analyzeVideo(frame){
  if(!frameWorker)frameWorker=new Worker('./frame-worker.js');
  return new Promise(async(resolve,reject)=>{
    const id=++frameSerial;
    const timer=setTimeout(()=>{frameWorker?.terminate();frameWorker=null;reject(new Error('端末内の画像解析がタイムアウトしました'));},30000);
    frameWorker.onmessage=({data})=>{if(data.id!==id)return;clearTimeout(timer);data.error?reject(new Error(data.error)):resolve(data.q);};
    frameWorker.onerror=()=>{clearTimeout(timer);frameWorker?.terminate();frameWorker=null;reject(new Error('端末内の画像解析を開始できません'));};
    try{const bytes=Uint8Array.from(atob(frame.split(',')[1]),c=>c.charCodeAt(0));
      const blob=new Blob([bytes],{type:'image/jpeg'});
      const original=await createImageBitmap(blob);
      const scale=Math.min(1,800/Math.max(original.width,original.height));
      const bitmap=await createImageBitmap(original,{resizeWidth:Math.round(original.width*scale),resizeHeight:Math.round(original.height*scale)});original.close();
      frameWorker.postMessage({id,bitmap,guide:guideQuad()},[bitmap]);
    }catch(e){clearTimeout(timer);reject(e);}
  });
}
async function loop(){
  if(!running)return;
  if(!busy){
    const removing=state.phase==='next' || (state.phase==='back' && !state.backReady);
    const frame=snapshot();
    if(frame){busy=true;analyzing=true;try{const q=await analyzeVideo(frame);if(skipRequested || undoRequested)throw new Error('capture action requested');if(!running)return;drawQuad(q);
      const observation=state.observe(q,frame,performance.now(),$('auto-next').checked);progress(observation.progress);updateControls();
      if(state.phase==='next'){
        const stillCaptured=q.detected && state.reference && difference(q.signature,state.reference)<12;
        captureStatus(stillCaptured?'saved':'blocked');
        instruction(stillCaptured?'この画像は保存済みです':q.detected?'一度、画面を空にしてください':'名刺を取り除いたか確認中です');
        quality($('auto-next').checked?'名刺を取り除いてください。確認できたらすぐ次へ進みます':'「次の名刺を開始」を押してください');
        if(observation.advance){resetCapture();instruction('次の名刺の表を置いてください',true);}
      }else if(!observation.duplicateFace && !observation.waitingFlip && !q.ready && q.warnings?.length){
        captureStatus('waiting');showCaptureWarning(q);
      }else{
        captureStatus(observation.duplicateFace?'saved':q.ready && !observation.waitingFlip?'ready':'waiting');
        instruction(observation.duplicateFace?'直前に保存した面です。次の名刺に替えてください':observation.waitingFlip?(observation.checkingEmpty?'名刺がないことを確認中…':'表は保存済みです。一度、名刺を画面の外へ'):q.ready?($('auto').checked?'画像を取り込みます':'撮影できます'):state.phase==='back'?'裏を置いてください（不在確認済み）':'名刺の表を置いてください');
        quality(observation.duplicateFace?'別の名刺でも似た画像の場合は点線に合わせて「枠内を撮影」で保存できます':observation.waitingFlip?(q.detected?'名刺がまだ見えています。裏がなければ「裏をスキップ」':'背景だけを映したまま、少しお待ちください'):q.warnings.join(' / ')||($('auto').checked?'品質OKの画像を保存します':'「枠内を撮影」を押してください'));
      }
      if(observation.trigger && $('auto').checked){analyzing=false;updateControls();await capture(observation.best.image,false,observation.best.q);}
    }catch(e){if(!skipRequested && !undoRequested){captureStatus('error');quality(e.message);progress(0);state.pause();}}finally{analyzing=false;busy=false;if(undoRequested)await undoCapture();else if(skipRequested)await skipBack();updateControls();}}
  }
  if(running)loopTimer=setTimeout(loop,(state.phase==='next' || (state.phase==='back' && !state.backReady))?80:280);
}
function showCaptureWarning(q){
  const hints=[];
  if(!q.detected)hints.push('名刺の辺を白い点線に近づけてください');
  if(q.warnings.includes('名刺が小さく写っています'))hints.push('カメラを近づけてください');
  if(q.warnings.includes('ピントが合っていません'))hints.push('カメラを止め、文字にピントを合わせてください');
  if(q.warnings.includes('画面が暗すぎます'))hints.push('手の影を避け、照明を明るくしてください');
  instruction(q.warnings.join(' ／ '));quality(hints.join('。'));
}
async function capture(frame,manual,q=null){
  if(state.phase==='next')return;
  const side=state.phase==='front'?'A':'B';
  // Keep exact request+image for retry when the response may have been lost.
  if(!pendingRequest){
    const detected=q||await analyzeVideo(frame);
    if(manual && running && detected.quad?.length!==4)detected.quad=guideQuad();
    if(detected.quad?.length!==4)throw Error('名刺の四隅を検出できません。撮り直してください');
    pendingRequest={request_id:requestId(),side,card_id:currentId,manual,client_quality_approved:!manual && !!detected.ready,browser_ocr:false,single:side==='A' && $('single').checked,image:frame,detected};
  }
  const used=pendingRequest;q=used.detected;captureStatus('saving');instruction('画像を保存しています');quality('そのままお待ちください');
  let c;try{c=await post('capture',used);}catch(e){if(e.status && e.status<500)pendingRequest=null;throw e;}pendingRequest=null;lastCapture={request_id:used.request_id,side:used.side,card_id:c.id};localStorage.setItem('namecard-last-capture',JSON.stringify(lastCapture));captureStatus('saved');
  const capturedSide=used.side;
  if(capturedSide==='A' && !used.single){
    currentId=c.id;localStorage.setItem('namecard-pending',c.id);state.phase='front';state.captured(q.signature,q.scene_signature);
    setStoredImage($('front-thumb'),c.id,'A');instruction('表を保存しました。一度、名刺を画面の外へ',true);quality('裏がなければ「裏をスキップ」を押してください');
  }else{
    state.phase='back';state.captured(q.signature,q.scene_signature);localStorage.removeItem('namecard-pending');
    instruction(used.single?'この画像は保存済みです':'両面とも保存済みです',true);quality('名刺を取り除くと次へ進みます。AI設定済みなら画像から読み取ります。未設定なら読み取り待ちになります');
  }
  progress(0);updateControls();updateCapturedCard(c);
}
$('manual').onclick=async()=>{if(busy)return;const frame=snapshot();if(!frame)return;busy=true;updateControls();try{await capture(frame,true);}catch(e){captureStatus('error');instruction('保存できませんでした');quality(e.message);toast(e.message+'。再度取得すると同じ保存リクエストを再試行します',true);}finally{busy=false;updateControls();}};
$('upload').onchange=async event=>{
  const file=event.target.files[0];if(!file)return;
  if(file.size>12*1024*1024){toast('12MB以下の画像を選んでください',true);event.target.value='';return;}
  stopCamera();busy=true;updateControls();
  try{const image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file);});const q=await post('analyze',{image,include_crop:false});await capture(image,true,q);toast('画像を保存しました');}
  catch(e){toast(e.message,true);}finally{busy=false;event.target.value='';updateControls();}
};
async function undoCapture(){
  busy=true;undoRequested=true;stopCamera();updateControls();
  try{
    const result=await post('captures/'+lastCapture.request_id+'/undo');
    lastCapture=null;localStorage.removeItem('namecard-last-capture');
    state.reset();resetCapture();
    if(result.side==='B' && result.card.status==='awaiting_back')await resume(result.card);
    toast(result.side==='B'?'裏の撮影を取り消しました。表は残しています。カメラを開始して撮り直せます':'表の撮影を取り消しました。カメラを開始して撮り直せます');
    await loadCards();
  }catch(e){toast(e.message,true);}
  finally{busy=false;undoRequested=false;updateControls();}
}
$('undo-capture').onclick=async()=>{
  if(!lastCapture || undoRequested || skipRequested || (busy && !analyzing))return;
  if(pendingRequest){toast('保存結果が未確認です。先に撮影を再送して結果を確認してください',true);return;}
  undoRequested=true;updateControls();instruction('直前の撮影を取り消しています');
  if(!busy)await undoCapture();
};
async function skipBack(){
  if(!currentId || state.phase!=='back'){skipRequested=false;return;}
  busy=true;skipRequested=true;updateControls();
  try{
    const card=await post('cards/'+currentId+'/skip');
    localStorage.removeItem('namecard-pending');state.phase='next';state.pause();
    captureStatus('saved');instruction('表だけで保存しました',true);
    quality('名刺を画面から取り除くと、自動で次へ進みます');
    updateCapturedCard(card);
  }catch(e){toast(e.message,true);}
  finally{busy=false;skipRequested=false;updateControls();}
}
$('skip').onclick=async()=>{
  if(!currentId || state.phase!=='back' || undoRequested || skipRequested || (busy && !analyzing))return;
  if(pendingRequest){toast('保存結果が未確認です。先に撮影ボタンで再送し、保存結果を確認してください',true);return;}
  skipRequested=true;updateControls();instruction('裏をスキップしています');
  // Accept the tap during analysis; discard that frame and serialize the write.
  if(!busy)await skipBack();
};
async function resume(c){$('single').checked=false;currentId=c.id;state.resume();localStorage.setItem('namecard-pending',c.id);const blob=await(await api(`cards/${c.id}/image/A`)).blob();
  const reader=new FileReader();reader.onload=async()=>{$('front-thumb').src=reader.result;try{const q=await post('analyze',{image:reader.result});state.reference=q.signature;}catch{}};reader.readAsDataURL(blob);
  captureStatus('waiting');instruction('表は保存済みです。一度、名刺を画面の外へ');quality('裏がなければ「裏をスキップ」を押してください');updateControls();}
function zoomButton(image){
  const button=document.createElement('button');button.type='button';button.className='zoom-trigger';
  button.setAttribute('aria-label',image.alt+'を拡大');
  button.onclick=()=>{
    $('zoom-image').src=image.src;$('zoom-image').alt=image.alt;
    $('image-zoom').classList.remove('actual-size');$('zoom-scale').textContent='原寸表示';
    $('image-zoom').showModal();
  };
  button.append(image);return button;
}
$('zoom-close').onclick=()=>$('image-zoom').close();
$('zoom-scale').onclick=()=>{
  const actual=$('image-zoom').classList.toggle('actual-size');
  $('zoom-scale').textContent=actual?'全体表示':'原寸表示';
};
function facePreview(members){
  const faces=members.flatMap(member=>member.sides.map(side=>({id:member.id,side:side.side})));
  const box=document.createElement('div');box.className='face-preview face-pair';box.classList.toggle('single-face',faces.length===1);
  faces.forEach((face,index)=>{
    const figure=document.createElement('figure'),image=document.createElement('img'),caption=document.createElement('figcaption');
    image.loading='lazy';image.decoding='async';setStoredImage(image,face.id,face.side);
    image.alt=`名刺画像 ${index+1}・${face.side}面`;
    image.onerror=()=>{image.alt='画像を読み込めません。一覧を更新してください';};
    caption.textContent=(members.length>1?`画像${index+1} · `:'')+face.side+'面';
    figure.append(zoomButton(image),caption);box.append(figure);
  });
  return box;
}
let loadedCards=[];
const viewNodes=new Map();
const columnLabels={reading:'ID',...labels,tags:'タグ'};
const defaultColumns=['reading','name','company','email'];
let selectedColumns=defaultColumns;
try{
  const saved=JSON.parse(localStorage.getItem('namecard-columns'));
  if(Array.isArray(saved))selectedColumns=Object.keys(columnLabels).filter(key=>saved.includes(key));
}catch{}
function chooseColumns(){
  const options=[];
  for(const [key,label] of Object.entries(columnLabels)){
    const option=document.createElement('label'),check=document.createElement('input');
    check.type='checkbox';check.checked=selectedColumns.includes(key);
    check.onchange=()=>{
      const checked=new Set(selectedColumns);
      if(check.checked)checked.add(key);else checked.delete(key);
      selectedColumns=Object.keys(columnLabels).filter(k=>checked.has(k));
      localStorage.setItem('namecard-columns',JSON.stringify(selectedColumns));
      viewNodes.clear();renderCards(loadedCards,false);
    };
    option.append(check,label);options.push(option);
  }
  const reset=document.createElement('button');reset.type='button';reset.textContent='リセット';
  reset.onclick=()=>{
    selectedColumns=[...defaultColumns];
    localStorage.removeItem('namecard-columns');
    for(const [index,key] of Object.keys(columnLabels).entries()){
      options[index].querySelector('input').checked=selectedColumns.includes(key);
    }
    viewNodes.clear();renderCards(loadedCards,false);
  };
  $('column-options').replaceChildren(...options,reset);
}
chooseColumns();
let displayedQuery='';
function highlight(node,value){
  const text=String(value||'');
  node.replaceChildren();
  const query=displayedQuery.toLowerCase(),lower=text.toLowerCase();
  let start=0,index;
  while(query && (index=lower.indexOf(query,start))!==-1){
    const mark=document.createElement('mark');mark.textContent=text.slice(index,index+query.length);
    node.append(text.slice(start,index),mark);start=index+query.length;
  }
  node.append(text.slice(start));
}
function columnValue(card,key){
  if(key==='tags')return [...new Set((card.matchGroup?.members||[card]).flatMap(c=>c.tags||[]))].join('、');
  if(key==='reading')return '#'+card.scan_id;
  return card.fields[key]||((key==='name'||key==='company')?card.fields[key+'_en']:'')||'';
}
function matchDetails(card){
  if(!displayedQuery)return null;
  const box=document.createElement('div'),needle=displayedQuery.toLowerCase();
  for(const member of card.matchGroup?.members||[card]){
    const entries=Object.entries(member.fields).map(([key,value])=>[labels[key],value,key]);
    entries.push(['ID','#'+member.scan_id,'reading']);
    for(const side of member.sides){
      const text=member.ocr_text?.[side.side]??(member.ocr||[]).filter(x=>x.side===side.side).map(x=>x.text).join('\n');
      entries.push([side.side+'面 OCR',text,null]);
    }
    for(const [label,value,key] of entries){
      const index=value?.toLowerCase().indexOf(needle)??-1;
      if(index<0 || (member.id===card.id && selectedColumns.includes(key)))continue;
      const line=document.createElement('div'),snippet=document.createElement('span');
      const start=Math.max(0,index-24),end=Math.min(value.length,index+needle.length+36);
      highlight(snippet,(start?'…':'')+value.slice(start,end)+(end<value.length?'…':''));
      line.append(label+' · ',snippet);box.append(line);
    }
  }
  box.className='match-details';return box.childElementCount?box:null;
}
let libraryView=localStorage.getItem('namecard-view')==='list'?'list':'tile';
function syncViewButtons(){for(const view of ['list','tile'])$('view-'+view).setAttribute('aria-pressed',String(libraryView===view));}
for(const view of ['list','tile'])$('view-'+view).onclick=()=>{if(view===libraryView)return;
  if(loadedCards.length || $('cards').children.length){
    const fragment=document.createDocumentFragment();fragment.append(...Array.from($('cards').children));viewNodes.set(libraryView,fragment);
  }
  libraryView=view;localStorage.setItem('namecard-view',view);syncViewButtons();
  if(viewNodes.has(view)){
    $('cards').classList.toggle('list-mode',view==='list');$('cards').replaceChildren(viewNodes.get(view));viewNodes.delete(view);
  }else renderCards(loadedCards,false);};
let libraryDescending=true,libraryRequest=0,librarySnapshot='';
$('library-sort').onchange=()=>{libraryDescending=$('library-sort').value==='reading';loadCards().catch(e=>toast(e.message,true));};
syncViewButtons();
function updateCapturedCard(card){
  librarySnapshot='';
  // The default newest-first view can use the saved record immediately.
  if(!$('tag-filter').value && !displayedQuery && !$('search').value && $('library-sort').value==='reading' && libraryDescending){
    const previous=loadedCards.find(item=>item.id===card.id);
    if(!previous || !previous.matchGroup || previous.matchGroup.members.length===1){
      const cards=loadedCards.filter(item=>item.id!==card.id);
      if(!$('single-only').checked || card.sides.length===1)cards.push(card);
      loadedCards=cards.sort((a,b)=>b.scan_id-a.scan_id);
      offset=loadedCards.length;
      viewNodes.clear();
      renderCards(loadedCards,false);
    }
  }
  // Reconcile search, groups and pagination while the camera tab is still open.
  loadCards().catch(e=>toast(e.message,true));
}
async function loadCards(append=false){
  const request=++libraryRequest;
  libraryLoading=true;
  const wasPending=readingPending;
  try{
  // Read status before the list: the final poll must include completed results.
  await refreshStatus();
  const pageOffset=append?offset:0;
  const query=$('search').value;
  document.querySelector('.library-options>summary').textContent=['絞り込み',$('tag-filter').value,$('single-only').checked?'片面のみ':''].filter(Boolean).join(' · ');
  const results=await json('groups?'+'q='+encodeURIComponent(query)+'&tag='+encodeURIComponent($('tag-filter').value)+'&offset='+pageOffset+'&single_only='+$('single-only').checked+'&sort='+$('library-sort').value+'&descending='+libraryDescending);
  if(request!==libraryRequest)return;
  displayedQuery=query;offset=pageOffset;
  const cards=results.map(g=>({...g.members.find(m=>m.fields.name||m.fields.name_en)||g.members[0],matchGroup:g,scan_id:g.scan_id}));offset+=cards.length;$('more').hidden=cards.length<100;
  const snapshot=JSON.stringify({query,cards});
  if(!append && snapshot===librarySnapshot)return;
  librarySnapshot=append?'':snapshot;
  loadedCards=append?loadedCards.concat(cards):cards;viewNodes.clear();
  renderCards(cards,append);
  }catch(error){readingPending=readingPending || wasPending;throw error;}finally{if(request===libraryRequest)libraryLoading=false;}
}
function setRetryAction(button,card){
  button.textContent='AI読み取りを再試行';
  button.onclick=async()=>{
    button.disabled=true;
    try{await post('cards/'+card.id+'/retry');await loadCards();}
    catch(e){toast(e.message,true);button.disabled=false;}
  };
}
function renderCards(cards,append){
  if(!append){$('cards').replaceChildren();$('cards').classList.toggle('list-mode',libraryView==='list');if(libraryView==='list'){const table=document.createElement('table');table.className='library-table';const head=document.createElement('thead'),row=document.createElement('tr');for(const [title,key] of [...selectedColumns.map(k=>[columnLabels[k],k]),['操作',null]]){const th=document.createElement('th');th.scope='col';th.dataset.column=key||'actions';if(defaultColumns.includes(key)){const active=$('library-sort').value===key;th.setAttribute('aria-sort',active?(libraryDescending?'descending':'ascending'):'none');const button=document.createElement('button');button.type='button';button.textContent=title+(active?(libraryDescending?' ↓':' ↑'):'');button.onclick=()=>{if(libraryLoading)return;libraryDescending=active?!libraryDescending:key==='reading';$('library-sort').value=key;loadCards().catch(e=>toast(e.message,true));};th.append(button);}else th.textContent=title;row.append(th);}head.append(row);table.append(head,document.createElement('tbody'));$('cards').append(table);}}

  if(!cards.length && !append){const empty=document.createElement('div');empty.className='empty';empty.textContent=$('single-only').checked?'片面のみの名刺はありません。':'該当する名刺はありません。';$('cards').append(empty);}
  for(const c of cards){const el=document.createElement('article');el.className='card';const badge=document.createElement('span');badge.className='status'+(c.status==='verified'?' done':'');badge.textContent=statusLabels[c.status];
    const title=document.createElement('h3');title.textContent=c.fields.name||c.fields.name_en||c.fields.company||c.fields.company_en||'名刺 '+new Date(c.created*1000).toLocaleString('ja-JP');
    const p=document.createElement('p');p.textContent=c.error||c.fields.email||`${c.sides.length}面保存 · ${c.back_state==='unpaired'?'表裏未指定':c.back_state==='skipped'?'裏面省略':'面A / 面B'}`;
    const b=document.createElement('button');
    if(c.status==='awaiting_back'){b.textContent='裏面撮影を再開';b.onclick=async()=>{try{if(currentId && currentId!==c.id && state.phase==='back')throw new Error('撮影中の名刺の裏面を完了または省略してください');await resume(c);document.querySelector('[data-tab="scan"]').click();}catch(e){toast(e.message,true);}};}
    else if(c.status==='error'){setRetryAction(b,c);}
    else{b.textContent=['queued','processing'].includes(c.status)?'処理中…':'確認';b.disabled=['queued','processing'].includes(c.status);b.onclick=()=>openEditor(c.id).catch(e=>toast(e.message,true));}
    el.append(badge);
    if(libraryView==='tile'){
      for(const key of selectedColumns){
        const value=columnValue(c,key);if(!value)continue;
        const item=document.createElement(key==='name'?'h3':'p');
        if(key==='reading')item.className='tile-id';
        highlight(item,value);el.append(item);
      }
      if(c.error)el.append(p);
    }
    const details=matchDetails(c);if(details)el.append(details);
    if(libraryView==='tile')el.append(facePreview(c.matchGroup?.members||[c]));
    el.append(b);
    if(c.matchGroup && c.matchGroup.members.length>1){
      b.hidden=true;
      const summary=document.createElement('p');summary.className='group-faces';summary.textContent=`${c.matchGroup.side_count}面を1枚の名刺として照合`;
      el.append(summary);
      c.matchGroup.members.forEach((member,i)=>{
        const row=document.createElement('div');row.className='face-actions';
        const open=document.createElement('button');open.textContent=`画像${i+1}を確認（${member.sides.length}面）`;
        open.disabled=!['pending','review','verified'].includes(member.status);
        open.onclick=()=>openEditor(member.id).catch(e=>toast(e.message,true));
        const remove=document.createElement('button');remove.className='delete-card';remove.textContent='削除';
        remove.onclick=async()=>{if(!confirm('この名刺と画像を完全に削除しますか？'))return;remove.disabled=true;try{await json(`cards/${member.id}`,{method:'DELETE'});if(currentId===member.id)resetCapture();toast('削除しました');await loadCards();}catch(e){toast(e.message,true);remove.disabled=false;}};
        if(member.status==='error'){
          open.disabled=false;
          setRetryAction(open,member);
          open.textContent='画像'+(i+1)+'のAI読み取りを再試行';
        }
        row.append(open,remove);el.append(row);
      });
    }
    if(!c.matchGroup || c.matchGroup.members.length===1){
      const remove=document.createElement('button');remove.className='delete-card';remove.textContent='削除';
      remove.onclick=async()=>{if(!confirm('この名刺と画像を完全に削除しますか？'))return;remove.disabled=true;try{await json(`cards/${c.id}`,{method:'DELETE'});if(currentId===c.id)resetCapture();toast('削除しました');await loadCards();}catch(e){toast(e.message,true);remove.disabled=false;}};
      el.append(remove);
    }
    if(libraryView==='list'){
      const row=document.createElement('tr');
      for(const key of selectedColumns){const cell=document.createElement('td');cell.dataset.label=columnLabels[key];highlight(cell,columnValue(c,key)||'—');row.append(cell);}
      const actions=document.createElement('td');title.remove();p.remove();badge.remove();el.className='list-actions';actions.append(el);row.append(actions);$('cards').querySelector('tbody').append(row);
    }else{
      const actions=document.createElement('div');actions.className='tile-actions';
      for(const button of [...el.children].filter(node=>node.tagName==='BUTTON' && !node.hidden))actions.append(button);
      if(actions.children.length)el.append(actions);
      $('cards').append(el);
    }
  }
}
$('tag-filter').onchange=()=>loadCards().catch(e=>toast(e.message,true));
$('single-only').onchange=()=>loadCards().catch(e=>toast(e.message,true));
$('more').onclick=()=>loadCards(true).catch(e=>toast(e.message,true));
let searchTimer;$('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>loadCards().catch(e=>toast(e.message,true)),300);};
let editorSide='A', ocrDraft={}, directionDraft={}, orientationDraft={};
let ocrResults={};
$('raw').oninput=()=>{ocrDraft[editorSide]=$('raw').value;};
$('reset-ocr').onclick=()=>{delete ocrDraft[editorSide];showEditorSide(editorSide);};
async function runSideOCR(){
  const card=editorRecord,side=editorSide;
  setExtracting(true);
  $('reextract-status').textContent=side+'面の簡易OCRを実行中…';
  try{
    const data=await recognizeSide(card.id,side,directionDraft[side]||'horizontal');
    if(!$('editor').open||editorRecord!==card)return;
    ocrResults[side]=data.text;delete ocrDraft[side];showEditorSide(editorSide);
    $('reextract-status').textContent=data.text.trim()?'':side+'面から文字を検出できませんでした';
  }catch(e){if(editorRecord===card)$('reextract-status').textContent=e.message;}
  finally{if(editorRecord===card)setExtracting(false);}
};
function buildFieldTable(c){
  const body=$('field-rows');body.replaceChildren();
  for(const [key,label] of Object.entries(labels)){
    const row=document.createElement('tr'),heading=document.createElement('th'),cell=document.createElement('td'),automatic=document.createElement('td');automatic.className='auto-column';const autoValue=document.createElement('div');autoValue.textContent=c.auto_fields[key]||'—';automatic.append(autoValue);
    heading.scope='row';const caption=document.createElement('label');caption.htmlFor='field-'+key;caption.textContent=label;heading.append(caption);
    const input=document.createElement('textarea');input.id='field-'+key;input.name=key;input.value=c.fields[key]||'';input.maxLength=4000;input.rows=1;
    const update=()=>{automatic.classList.toggle('field-difference',input.value!==(c.auto_fields[key]||''));heading.classList.toggle('field-empty',!input.value.trim());input.style.height='auto';input.style.height=Math.max(28,input.scrollHeight)+'px';};
    input.oninput=update;cell.append(input);row.append(heading,cell,automatic);body.append(row);update();
  }
}
function fitFieldRows(){for(const input of $('field-rows').querySelectorAll('textarea')){input.style.height='auto';input.style.height=Math.max(28,input.scrollHeight)+'px';}}
function showEditorSide(side){
  editorSide=side;
  for(const panel of $('review-images').children){
    const active=panel.dataset.side===side;
    panel.classList.toggle('selected-side',active);
    panel.querySelector('button').setAttribute('aria-pressed',String(active));
  }
  $('raw').value=ocrDraft[side]??ocrResults[side]??'';

}
async function openEditor(id,draft=null){
  editorRecord=await json('cards/'+id);if(draft)editorRecord.fields=draft.fields;const c=editorRecord;orientationDraft=Object.fromEntries(Object.entries(draft?.card_orientation||c.card_orientation||{}).filter(([side])=>c.sides.some(s=>s.side===side)));directionDraft=Object.fromEntries(Object.entries(draft?.ocr_direction||c.ocr_direction||{}).filter(([side])=>c.sides.some(s=>s.side===side)));ocrDraft={};ocrResults={};$('review-images').classList.remove('two-portrait');$('review-images').replaceChildren();imageUrls.forEach(u=>URL.revokeObjectURL(u));imageUrls=[];
  for(const s of c.sides){
    const blob=await(await api(`cards/${id}/image/${s.side}`)).blob();const url=URL.createObjectURL(blob);imageUrls.push(url);
    const panel=document.createElement('div');panel.dataset.side=s.side;
    const img=document.createElement('img');img.src=url;img.alt=s.side+'面の補正済み画像';img.onload=()=>{
      img.classList.toggle('portrait-card',img.naturalHeight>img.naturalWidth);
      const images=$('review-images').querySelectorAll('img');
      $('review-images').classList.toggle('two-portrait',images.length===2 && [...images].every(i=>i.naturalHeight>i.naturalWidth));
    };
    const zoom=zoomButton(img);zoom.addEventListener('click',()=>showEditorSide(s.side));
    const select=document.createElement('button');select.type='button';select.textContent=s.side+'面';select.onclick=()=>showEditorSide(s.side);
    const toolMenu=document.createElement('details');toolMenu.className='image-tool-menu';const toolSummary=document.createElement('summary');toolSummary.textContent='画像を調整';toolMenu.append(toolSummary);const tools=document.createElement('div');tools.className='image-tools';toolMenu.append(tools);
    function action(label,description,handler,current=false){
      const button=document.createElement('button');button.type='button';button.textContent=label;button.title=description;button.setAttribute('aria-label',s.side+'面：'+description);
      if(current){button.disabled=true;button.dataset.current='true';}
      button.onclick=()=>{showEditorSide(s.side);handler();};tools.append(button);
    }
    action('左回転','左へ90度回転',()=>rotateImage(false));
    action('右回転','右へ90度回転',()=>rotateImage(true));
    action('拡大','画像を拡大',()=>zoom.click());
    action('OCR','簡易OCRを実行',runSideOCR);
    action('表面','表面に設定',()=>assignSide('A'),s.side==='A');
    action('裏面','裏面に設定',()=>assignSide('B'),s.side==='B');
    if(c.sides.length>1)action('削除','この面を削除',deleteSide);
    select.textContent=s.side==='A'?'A面（表）':'B面（裏）';
    panel.append(select,zoom,toolMenu);$('review-images').append(panel);
  }
  $('review-warnings').replaceChildren();for(const w of c.warnings.filter(w=>!w.startsWith('自動抽出は未確認') && !w.startsWith('ローカル画像モデル:') && !w.startsWith('OCRの文字評価値が低い'))){const p=document.createElement('p');p.textContent=w;$('review-warnings').append(p);}
  $('extraction-engine').textContent='読み取り: '+c.extraction_engine;
  buildFieldTable(c);showEditorSide(c.sides[0]?.side||'A');

  $('reextract-status').textContent='';
  $('edit-tags').value=draft?.tagText??(c.tags||[]).join('、');
  $('verified').checked=draft?draft.verified:c.status==='verified';if(!$('editor').open)$('editor').showModal();requestAnimationFrame(fitFieldRows);
}
window.addEventListener('resize',()=>{if($('editor').open)fitFieldRows();});
let rotatingImage=false;
async function rotateImage(clockwise){
  if(rotatingImage)return;rotatingImage=true;
  const side=editorSide;
  const draft={tagText:$('edit-tags').value,fields:Object.fromEntries(Object.keys(labels).map(key=>[key,$('edit-form').elements.namedItem(key).value])),verified:$('verified').checked,ocr_direction:structuredClone(directionDraft),card_orientation:structuredClone(orientationDraft)};
  setExtracting(true);
  try{
    const result=await post(`cards/${editorRecord.id}/sides/${side}/rotate`,{clockwise,version:editorRecord.version});
    draft.card_orientation[side]=result.card_orientation[side];
    await openEditor(result.id,draft);showEditorSide(side);$('reextract-status').textContent='回転しました';
  }catch(e){toast(e.message,true);}finally{rotatingImage=false;setExtracting(false);}
}
async function assignSide(target){
  const source=editorSide;
  const draft={tagText:$('edit-tags').value,fields:Object.fromEntries(Object.keys(labels).map(key=>[key,$('edit-form').elements.namedItem(key).value])),verified:$('verified').checked};
  const results=ocrResults,edits=ocrDraft;
  setExtracting(true);
  try{
    const card=await post(`cards/${editorRecord.id}/sides/${source}/assign`,{target,version:editorRecord.version});
    if(lastCapture?.card_id===card.id){lastCapture=null;localStorage.removeItem('namecard-last-capture');updateControls();}
    await openEditor(card.id,draft);
    for(const [from,to] of [['A','B'],['B','A']]){
      if(from in results)ocrResults[to]=results[from];
      if(from in edits)ocrDraft[to]=edits[from];
    }
    showEditorSide(target);await loadCards();
  }catch(e){toast(e.message,true);}finally{setExtracting(false);}
}
async function deleteSide(){
  if(editorRecord.sides.length<2 || !confirm(editorSide+'面の画像を削除しますか？'))return;
  setExtracting(true);
  const draft={tagText:$('edit-tags').value,fields:Object.fromEntries(Object.keys(labels).map(key=>[key,$('edit-form').elements.namedItem(key).value])),verified:$('verified').checked,ocr_direction:structuredClone(directionDraft),card_orientation:structuredClone(orientationDraft)};
  try{await json(`cards/${editorRecord.id}/sides/${editorSide}`,{method:'DELETE'});await openEditor(editorRecord.id,draft);await refreshStatus();toast('面を削除しました。項目の値は保持しています');}
  catch(e){toast(e.message,true);}finally{setExtracting(false);}
}
let reextractTimer=null;
function setExtracting(active){
  $('reextract-editor').disabled=active;
  for(const button of $('review-images').querySelectorAll('button'))button.disabled=active||button.dataset.current==='true';
  for(const el of $('edit-form').querySelectorAll('textarea,input,button'))el.disabled=active;
  $('raw').disabled=active;$('reset-ocr').disabled=active;
}
$('compare-auto').onchange=()=>{$('fields').classList.toggle('show-auto',$('compare-auto').checked);requestAnimationFrame(fitFieldRows);};
$('reextract-editor').onclick=async()=>{
  const id=editorRecord.id;setExtracting(true);
  try{
    const fields=Object.fromEntries(Object.keys(labels).map(key=>[key,$('edit-form').elements.namedItem(key).value]));
    if(JSON.stringify(normalizeTags([$('edit-tags').value]))!==JSON.stringify(editorRecord.tags||[]) || Object.keys(labels).some(k=>fields[k] !== (editorRecord.fields[k]||'')) || $('verified').checked !== (editorRecord.status==='verified') || JSON.stringify(directionDraft)!==JSON.stringify(editorRecord.ocr_direction||{}) || JSON.stringify(orientationDraft)!==JSON.stringify(editorRecord.card_orientation||{})){
      editorRecord=await json('cards/'+id,{method:'PUT',body:JSON.stringify({fields,tags:normalizeTags([$('edit-tags').value]),ocr_direction:directionDraft,card_orientation:orientationDraft,unassigned:editorRecord.unassigned||[],verified:$('verified').checked,version:editorRecord.version})});
    }
    await post(`cards/${id}/reextract`);$('reextract-status').textContent='再読み込み中… 手修正した項目は保持します';readingPending=true;
    const poll=async()=>{
      if(!$('editor').open || editorRecord.id!==id)return;
      try{
        const c=await json('cards/'+id);
        if(['queued','processing'].includes(c.status)){reextractTimer=setTimeout(poll,2000);return;}
        await openEditor(id);$('reextract-status').textContent=c.error||(c.status==='pending'?'AIは読み取り待ちです。接続設定後に実行できます':c.status==='error'?'再読み込みに失敗しました。再試行できます':'再読み込みが完了しました');
        setExtracting(false);await refreshStatus();
      }catch(e){$('reextract-status').textContent=e.message;setExtracting(false);}
    };
    reextractTimer=setTimeout(poll,1500);
  }catch(e){$('reextract-status').textContent=e.message;setExtracting(false);}
};
$('editor').addEventListener('close',()=>{clearTimeout(reextractTimer);ocrDraft={};ocrResults={};$('raw').value='';setExtracting(false);});
$('export-all').onclick=async event=>{
  const button=event.currentTarget;button.disabled=true;
  try{
    const archive=await exportArchive(labels,await json('export-ids'),id=>json('cards/'+id),
      async(id,side)=>(await api('cards/'+id+'/image/'+side)).arrayBuffer(),
      (i,n)=>{button.textContent='書き出し中 '+i+'/'+n;});
    const url=URL.createObjectURL(archive);
    const link=document.createElement('a');link.href=url;link.download='namecards.zip';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }catch(e){toast(e.message,true);}finally{button.disabled=false;button.textContent='エクスポート';}
};
$('import-open').onclick=()=>$('import-card').click();
$('import-card').onchange=async event=>{
  const file=event.target.files[0];if(!file)return;let imported=0;
  try{
    if(file.name.toLowerCase().endsWith('.zip')){
      const response=await server('import-zip',{method:'POST',body:file,headers:{'Content-Type':'application/zip'}});
      const result=await response.json();if(!response.ok)throw Error(result.detail);
      imported=result.imported;
    }else if(file.name.toLowerCase().endsWith('.jsonl')){
      const reader=file.stream().pipeThrough(new TextDecoderStream()).getReader();let pending='';
      while(true){
        const {value,done}=await reader.read();pending+=value||'';
        const lines=pending.split('\n');pending=done?'':lines.pop();
        for(const line of lines)if(line.trim()){await post('import',JSON.parse(line));imported++;}
        if(done)break;
      }
    }else{await post('import',JSON.parse(await file.text()));imported++;}
    toast(imported+'件を取り込みました');
  }catch(e){toast(imported+'件取り込み済み。'+e.message,true);}
  finally{event.target.value='';if(imported)await loadCards();}
};
$('close-editor').onclick=()=>$('editor').close();
$('edit-form').onsubmit=async event=>{
  event.preventDefault();const b=event.submitter;b.disabled=true;
  try{
    const fields=Object.fromEntries(Object.keys(labels).map(key=>[key,event.target.elements.namedItem(key).value]));
    await json('cards/'+editorRecord.id,{method:'PUT',body:JSON.stringify({fields,tags:normalizeTags([$('edit-tags').value]),ocr_direction:directionDraft,card_orientation:orientationDraft,unassigned:editorRecord.unassigned||[],verified:$('verified').checked,version:editorRecord.version})});
    $('editor').close();toast('修正を保存しました');await loadCards();
  }catch(e){toast(e.message,true);}finally{b.disabled=false;}
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopCamera();});
window.addEventListener('pagehide',stopCamera);
// Refresh processing states only when the user is looking at the list, never interrupt an edit.
setInterval(()=>{if(readingPending && !libraryLoading && currentTab==='library' && !$('editor').open && !document.hidden)loadCards().catch(()=>{});},7000);

updateControls();

setInterval(()=>{if(readingPending && currentTab==='scan' && !document.hidden)refreshStatus().catch(()=>{});},3000);

initSettings(async()=>{await refreshStatus();if(currentTab==='library'&&!$('editor').open)await loadCards();},message=>toast(message,true))
  .catch(e=>toast(e.message,true)).finally(connect);
