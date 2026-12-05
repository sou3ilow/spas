// Pure state machine: a captured face cannot immediately be captured again.
export const difference = (a,b) => !a || !b || a.length !== b.length ? 255 : a.reduce((s,v,i)=>s+Math.abs(v-b[i]),0)/a.length;
export class CaptureState {
  constructor(){this.reset();}
  reset(){this.previousCardFace=null;this.phase='front';this.reference=null;this.sceneReference=null;this.backReady=false;this.backDetected=false;this.pause();}
  pause(){this.previous=null;this.previousEmpty=false;this.lastSeen=null;}
  resume(){this.reset();this.phase='back';this.backReady=false;this.backDetected=false;}
  captured(signature,sceneSignature=null){
    this.reference=signature;this.sceneReference=sceneSignature;this.pause();this.backReady=false;this.backDetected=false;
    this.phase=this.phase==='front'?'back':'next';
  }
  nextCard(){const saved=this.reference;this.reset();this.previousCardFace=saved;}
  confirmRemoval(q,now,enabled=true){
    const contiguous=this.lastSeen!==null && now-this.lastSeen<1500;
    const scene=this.sceneReference && q.scene_signature?q.scene_signature:q.signature;
    const changed=this.sceneReference && q.scene_signature?
      difference(scene,this.sceneReference)>6:difference(scene,this.reference)>18;
    const empty=!!(enabled && this.reference && !q.detected && changed);
    const confirmed=empty && this.previousEmpty && contiguous && difference(scene,this.previous)<12;
    this.previous=scene;this.previousEmpty=empty;this.lastSeen=now;
    return {confirmed,empty};
  }
  observe(q,image,now,autoNext=true){
    if(this.phase==='next' || (this.phase==='back' && !this.backReady)){
      const {confirmed,empty}=this.confirmRemoval(q,now,this.phase==='back' || autoNext);
      if(this.phase==='next')return {progress:confirmed?100:empty?50:0,trigger:false,
        advance:confirmed,waitingRemoval:true};
      this.backReady=confirmed;
      return {progress:confirmed?100:empty?50:0,trigger:false,
        waitingFlip:!confirmed,checkingEmpty:empty && !confirmed};
    }
    // Keep the last saved face across the transition to the next card. A brief
    // false absence must not turn that same back into the next card's front.
    if(this.phase==='front' && q.detected && this.previousCardFace &&
      difference(q.signature,this.previousCardFace)<8){
      return {progress:0,trigger:false,duplicateFace:true};
    }
    if(this.phase==='back' && q.detected)this.backDetected=true;
    // After confirmed removal, accept the first quality-approved detected face,
    // including a back whose design resembles the front. No extra dwell.
    if(!q.detected || !q.ready)return {progress:0,trigger:false,waitingFlip:false};
    return {progress:100,trigger:true,best:{image,q}};
  }
}
