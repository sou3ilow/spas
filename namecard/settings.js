import {server} from './local-api.js';
import {providers} from './ai-client.js';
import {defaultBedrockEndpoint} from './recognition.mjs';
const $=id=>document.getElementById(id);
const deferredSetupKey='namecard-ai-setup-deferred';
async function settings(){const response=await server('settings');if(!response.ok)throw Error('設定を取得できません');return response.json();}
export async function initSettings(changed,reportError){
  function show(s){
    const provider=$('ai-provider'),token=$('api-token'),endpoint=$('api-endpoint'),clear=$('clear-token');
    provider.value=s.provider;endpoint.value=s.endpoint||defaultBedrockEndpoint;token.value='';clear.checked=false;
    const pending=$('process-pending');
    pending.checked=false;
    function update(){
      const bedrock=provider.value==='bedrock',selected=providers[provider.value];
      const hasToken=s.has_tokens[provider.value];
      $('bedrock-settings').hidden=!bedrock;
      endpoint.disabled=!bedrock;
      $('clear-token-option').hidden=!hasToken;
      pending.disabled=!(token.value.trim()||(hasToken&&!clear.checked));
      if(pending.disabled)pending.checked=false;
      $('api-token-label').textContent=selected.credential;
      $('fixed-model').textContent='モデル: '+selected.model;
      $('token-note').textContent=hasToken?'空欄なら現在のトークンを維持します。':'トークンはこのタブのメモリに保持します。';
    }
    provider.onchange=()=>{token.value='';clear.checked=false;update();};
    token.oninput=update;clear.onchange=update;
    update();
    $('settings-skip').hidden=s.initialized;
    $('settings-status').textContent='';if(!$('settings-dialog').open)$('settings-dialog').showModal();
  }
  async function save(){
    const button=$('settings-save'),selection=$('ai-provider');
    const process=$('process-pending').checked;
    button.disabled=selection.disabled=true;
    try{
      const provider=selection.value;
      const body={provider,token:$('api-token').value,clear_token:$('clear-token').checked};
      if(provider==='bedrock')body.endpoint=$('api-endpoint').value;
      const response=await server('settings',{method:'PUT',body:JSON.stringify(body)});
      const result=await response.json();if(!response.ok)throw Error(result.detail||'設定を保存できません');
      $('api-token').value='';$('settings-dialog').close();
      if(process && result.configured){
        try{
          const queued=await server('read-pending',{method:'POST',body:'{}'});
          if(!queued.ok)throw Error((await queued.json()).detail);
        }catch(e){reportError('設定は保存しました。未処理の読み取りを開始できませんでした。'+e.message);}
      }
      await changed();
    }catch(e){$('settings-status').textContent=e.message;}finally{button.disabled=selection.disabled=false;}
  }
  $('api-settings').onclick=()=>settings().then(show).catch(e=>reportError(e.message));
  $('settings-dialog').addEventListener('close',()=>{$('api-token').value='';});
  $('settings-close').onclick=()=>$('settings-dialog').close();
  $('settings-form').onsubmit=e=>{e.preventDefault();save();};
  $('settings-skip').onclick=()=>{
    localStorage.setItem(deferredSetupKey,'true');
    $('api-token').value='';
    $('settings-dialog').close();
  };
  const initial=await settings();
  if(!initial.initialized && !localStorage.getItem(deferredSetupKey))show(initial);
}
