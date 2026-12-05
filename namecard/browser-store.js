import {labels,normalizeTags} from './fields.js';
import {readArchive} from './archive.mjs';
import {bedrockEndpoint,providers,recognizeImages} from './ai-client.js';
import {defaultBedrockEndpoint,maxImageBytes} from './recognition.mjs';

const scope='meishi:'+new URL('.',import.meta.url).pathname;
const keys=Object.keys(labels);
const blank=()=>Object.fromEntries(keys.map(key=>[key,'']));
const uuid=()=>crypto.randomUUID();
const json=(value,status=200)=>Response.json(value,{status});
const demand=(ok,message)=>{if(!ok)throw Error(message);};
function result(request){
  return new Promise((resolve,reject)=>{
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
const opening=indexedDB.open(scope,1);
opening.onupgradeneeded=()=>{
  opening.result.createObjectStore('cards',{keyPath:'id'});
  opening.result.createObjectStore('images');
  opening.result.createObjectStore('meta');
};
const database=result(opening);
async function transaction(mode,action){
  const tx=(await database).transaction(['cards','images','meta'],mode);
  const done=new Promise((resolve,reject)=>{
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('保存できませんでした'));
  });
  const stores=Object.fromEntries([...tx.objectStoreNames].map(name=>[name,tx.objectStore(name)]));
  try{const value=await action(stores);await done;return value;}
  catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}
}
const read=fn=>transaction('readonly',fn);
const write=fn=>transaction('readwrite',fn);
// Remove credentials written by earlier releases without loading them.
for(const storage of [localStorage,sessionStorage])storage.removeItem(scope+' token');
const tokens={bedrock:'',claude:''};
function settings(){
  const endpoint=localStorage.getItem(scope+' endpoint')||defaultBedrockEndpoint;
  const saved=localStorage.getItem(scope+' provider');
  const provider=Object.hasOwn(providers,saved)?saved:'bedrock';
  const has_tokens=Object.fromEntries(Object.entries(tokens).map(([key,token])=>[key,!!token]));
  return {endpoint,provider,has_tokens,configured:has_tokens[provider],
    initialized:!!saved||!!localStorage.getItem(scope+' endpoint'),
    model:providers[provider].model};
}
function baseCard(){
  return {id:uuid(),version:1,created:Date.now()/1000,status:'awaiting_back',back_state:'waiting',
    tags:[],fields:blank(),auto_fields:{},manual_fields:[],sides:[],warnings:[],unassigned:[],ocr_direction:{},
    card_orientation:{},extraction_engine:'未読み取り',error:''};
}
async function insert(stores,card){
  card.scan_id=(await result(stores.meta.get('sequence'))||0)+1;
  stores.meta.put(card.scan_id,'sequence');stores.cards.add(card);
}
function queue(card){
  card.status=settings().configured?'queued':'pending';card.error='';card.job=uuid();
}
function fieldsOf(fields){
  return Object.fromEntries(keys.map(k=>[k,typeof fields?.[k]==='string'?fields[k]:'']));
}
function putSide(stores,card,side,blob,quality={},request_id=uuid()){
  const imageKey=uuid();
  stores.images.put(blob,imageKey);card.sides.push({side,quality,request_id,imageKey});
}
function groups(cards){
  const parent=new Map(),seen=new Map();
  function root(id){while(parent.has(id))id=parent.get(id);return id;}
  cards.sort((a,b)=>a.scan_id-b.scan_id);
  for(const card of cards){
    const name=(card.fields.name||card.fields.name_en||'').normalize('NFKC').toLowerCase().replace(/[\s・.]+/g,'');
    const contacts=[];
    for(const mail of card.fields.email.normalize('NFKC').toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]+/g)||[]){
      if(/^(info|contact|sales|support|office|admin|hello|inquiry)@/.test(mail)){if(name)contacts.push(name+':'+mail);}
      else contacts.push(mail);
    }
    if(name)for(const line of card.fields.phone.split('\n')){
      const digits=line.trim().replace(/^\+81/,'0').replace(/\D/g,'');
      if(digits.length>=9&&digits.length<=15)contacts.push(name+':'+digits);
    }
    for(const key of contacts){
      if(seen.has(key)){const a=root(card.id),b=root(seen.get(key));if(a!==b)parent.set(a,b);}
      else seen.set(key,card.id);
    }
  }
  const map=new Map();
  for(const c of cards){const id=root(c.id);if(!map.has(id))map.set(id,[]);map.get(id).push(c);}
  return [...map.values()].map(members=>({id:members[0].id,scan_id:members[0].scan_id,members,
    side_count:members.reduce((n,c)=>n+c.sides.length,0)}));
}
async function recognize(card){
  const {endpoint,provider,configured}=settings(),token=tokens[provider];
  demand(configured,'AI接続を設定してください');
  const images=[];
  for(const s of card.sides){
    const blob=await read(db=>result(db.images.get(s.imageKey)));
    demand(blob && blob.size<=maxImageBytes,'AI用の画像が大きすぎるか、画像がありません');
    const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(blob);});
    images.push({side:s.side,data});
  }
  return recognizeImages(provider,{endpoint,token},images);
}
let scheduled=false;
function schedule(){
  if(scheduled)return;
  scheduled=true;
  setTimeout(async()=>{
    scheduled=false;
    try{await navigator.locks.request(scope+' reading',async()=>{
      while(settings().configured){
        const card=await write(async db=>{
          const c=(await result(db.cards.getAll())).find(c=>['queued','processing'].includes(c.status));
          if(c){c.status='processing';c.version++;db.cards.put(c);}return c;
        });
        if(!card)break;
        let extraction,error;
        try{extraction=await recognize(card);}catch(e){error=e.message||'AI読み取りに失敗しました';}
        await write(async db=>{
          const c=await result(db.cards.get(card.id));if(!c||c.job!==card.job||c.status!=='processing')return;
          if(error){c.error=error;c.status='error';}
          else{const {fields,engine}=extraction;c.auto_fields=fieldsOf(fields);
            for(const k of keys)if(!c.manual_fields.includes(k))c.fields[k]=c.auto_fields[k];
            c.status='review';c.extraction_engine=engine;}
          c.version++;db.cards.put(c);
        });
      }
    });}catch(e){console.error('読み取り待ちの処理',e.message);}
  },0);
}
schedule();
async function importCards(entries){
  await write(async db=>{
    for(const entry of entries){
      const c=baseCard();c.tags=normalizeTags(entry.tags||[]);c.fields=fieldsOf(entry.fields);c.manual_fields=[...keys];
      c.status='review';c.extraction_engine='インポート';
      for(const s of entry.sides)putSide(db,c,s.side,s.blob,s.quality);
      c.back_state=c.sides.length===2?'captured':'skipped';await insert(db,c);
    }
  });
  return {imported:entries.length};
}
async function dispatch(path,options){
  const url=new URL(path,'https://local.invalid/'),q=url.searchParams;
  const [route,id,action,side,operation]=url.pathname.slice(1).split('/');
  const method=options.method||'GET';
  if(route==='import-zip')return importCards(await readArchive(options.body,labels));
  const b=options.body?JSON.parse(options.body):{};
  if(route==='settings'){
    if(method==='PUT'){
      const provider=b.provider||'bedrock';
      demand(Object.hasOwn(providers,provider),'AIの接続先を選んでください');
      if(provider==='bedrock'){
        const endpoint=bedrockEndpoint(b.endpoint);
        localStorage.setItem(scope+' endpoint',endpoint);
      }
      tokens[provider]=(b.token||'').trim()||(b.clear_token?'':tokens[provider]);
      localStorage.setItem(scope+' provider',provider);
    }
    schedule();return settings();
  }
  if(route==='read-pending'){
    demand(settings().configured,'AI設定が必要です');
    await write(async db=>{for(const c of await result(db.cards.getAll()))if(c.status==='pending'){queue(c);c.version++;db.cards.put(c);}});
    schedule();return {};
  }
  if(['groups','status','export-ids'].includes(route)){
    const cards=await read(db=>result(db.cards.getAll()));
    if(route==='export-ids')return cards.sort((a,b)=>a.scan_id-b.scan_id).map(c=>c.id);
    let list=groups(cards);
    if(route==='status'){
      const counts={};let reading=0;
      for(const c of cards){counts[c.status]=(counts[c.status]||0)+1;if(['queued','processing'].includes(c.status))reading+=c.sides.length;}
      const tags=[...new Set(cards.flatMap(c=>c.tags||[]))].sort((a,b)=>a.localeCompare(b,'ja'));
      const ai=settings();
      return {counts,tags,ai_image_only:true,configured:ai.configured,engine:ai.model,card_count:list.length,reading_side_count:reading};
    }
    const needle=(q.get('q')||'').toLowerCase(),sort=q.get('sort')||'reading';
    list=list.filter(g=>(!q.get('tag')||g.members.some(c=>c.tags?.includes(q.get('tag'))))&&(q.get('single_only')!=='true'||g.side_count===1)&&g.members.some(c=>['#'+c.scan_id,...Object.values(c.fields)].some(v=>v.toLowerCase().includes(needle))));
    function value(g){const f=(g.members.find(c=>c.fields.name||c.fields.name_en)||g.members[0]).fields;return f[sort]||f[sort+'_en']||'';}
    const descending=q.get('descending')==='true'?-1:1;
    list.sort((a,b)=>sort==='reading'?descending*(a.scan_id-b.scan_id):
      Number(!value(a))-Number(!value(b))||descending*value(a).localeCompare(value(b),'ja'));
    const offset=Number(q.get('offset'));return list.slice(offset,offset+100);
  }
  if(route==='import'){
    const sides=[];
    for(const s of b.images){
      demand(['A','B'].includes(s.side)&&!sides.some(x=>x.side===s.side),'面の指定が不正です');
      sides.push({side:s.side,quality:s.quality,blob:await(await fetch(s.cropped_image)).blob()});
    }
    return importCards([{fields:b.card?.fields,tags:b.card?.tags,sides}]);
  }
  if(route==='capture'){
    const blob=await(await fetch(b.cropped_image)).blob();
    const card=await write(async db=>{
      const all=await result(db.cards.getAll()),prior=all.find(c=>c.sides.some(s=>s.request_id===b.request_id));
      if(prior)return prior;
      const c=b.side==='A'?baseCard():all.find(c=>c.id===b.card_id);
      demand(c?.status==='awaiting_back','裏面待ちの名刺がありません');
      putSide(db,c,b.side,blob,b.quality,b.request_id);
      if(b.side==='B'||b.single){c.back_state=b.single?'skipped':'captured';queue(c);}
      if(b.side==='A')await insert(db,c);else{c.version++;db.cards.put(c);}return c;
    });schedule();return card;
  }
  if(route==='captures'&&action==='undo')return write(async db=>{
    const c=(await result(db.cards.getAll())).find(c=>c.sides.some(s=>s.request_id===id));
    demand(c && c.sides.at(-1).request_id===id,'取消できる撮影がありません');
    const s=c.sides.pop();db.images.delete(s.imageKey);
    if(!c.sides.length)db.cards.delete(c.id);
    else{c.status='awaiting_back';c.back_state='waiting';c.job=null;c.version++;db.cards.put(c);}
    return {side:s.side,card:c};
  });
  demand(route==='cards','不明な操作です');
  if(method==='GET')return read(async db=>{
    const c=await result(db.cards.get(id));demand(c,'名刺が見つかりません');
    if(action!=='image')return c;
    const s=c.sides.find(s=>s.side===side);demand(s,'画像がありません');
    return new Response(await result(db.images.get(s.imageKey)));
  });
  const updates=[];
  for(const u of b.image_updates||[])updates.push({...u,blob:await(await fetch(u.image)).blob()});
  const rotated=b.rendered_image?await(await fetch(b.rendered_image)).blob():null;
  const card=await write(async db=>{
    const c=await result(db.cards.get(id));demand(c,'名刺が見つかりません');
    if(b.version!=null)demand(b.version===c.version,'別画面で更新されました。開き直してください');
    if(!action&&method==='DELETE'){for(const s of c.sides)db.images.delete(s.imageKey);db.cards.delete(id);return {};}
    if(!action&&method==='PUT'){
      const f=fieldsOf(b.fields);for(const k of keys)if(f[k]!==c.fields[k]&&!c.manual_fields.includes(k))c.manual_fields.push(k);
      if(b.tags!==undefined)c.tags=normalizeTags(b.tags);
      c.fields=f;c.card_orientation=b.card_orientation;c.ocr_direction=b.ocr_direction;
      c.status=b.verified?'verified':'review';
      for(const u of updates){const s=c.sides.find(s=>s.side===u.side);db.images.put(u.blob,s.imageKey);s.quality=u.quality;}
    }else if(['skip','reextract','retry'].includes(action)){
      if(action==='skip'){demand(c.status==='awaiting_back','裏面待ちではありません');c.back_state='skipped';}
      if(action!=='skip')demand(settings().configured,'AIの接続先を設定してください');
      queue(c);
    }else if(action==='sides'){
      const s=c.sides.find(s=>s.side===side);demand(s,'面がありません');
      if(operation==='rotate'){db.images.put(rotated,s.imageKey);s.quality=b.quality;c.card_orientation[side]=b.orientation;}
      else if(operation==='assign'){
        const other=c.sides.find(s=>s.side===b.target);if(other)other.side=side;s.side=b.target;
        for(const map of [c.card_orientation,c.ocr_direction]){const before={...map};delete map[side];delete map[b.target];
          if(before[side])map[b.target]=before[side];if(before[b.target])map[side]=before[b.target];}
      }else if(method==='DELETE'){demand(c.sides.length>1,'最後の画像は削除できません');db.images.delete(s.imageKey);c.sides=c.sides.filter(item=>item!==s);c.back_state='skipped';}
      else throw Error('不明な画像操作です');
    }else throw Error('不明な操作です');
    c.sides.sort((a,b)=>a.side.localeCompare(b.side));c.version++;db.cards.put(c);return c;
  });
  if(card.status==='queued')schedule();return card;
}
export async function server(path,options={}){
  try{const value=await dispatch(path,options);return value instanceof Response?value:json(value);}
  catch(e){return json({detail:e.message||'端末内の処理に失敗しました'},400);}
}
