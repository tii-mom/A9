// One deterministic stereo plate per gesture, shared by live and exported cuts.
// Only the sustained finger pressure needs a live audio node.
import {beats,manualBeats} from './deal.js';
const cache=new Map();
const sr=48000;
export function releaseFoley(){
  cache.clear();
}
export function foley(id) {
  if(cache.has(id))return cache.get(id);
  const level=Number(id.slice(-1));
  const [begin,face,end]=(/^(hand|pair)/.test(id)?manualBeats:beats)[level]||[0,0,.61];
  const edge=(begin+face)/2;
  const buffer=new AudioBuffer({numberOfChannels:2,length:Math.ceil((end+.05)*sr),sampleRate:sr});
  const l=buffer.getChannelData(0),r=buffer.getChannelData(1);
  let seed=167+level;
  const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2147483648)-1;

  // Damped resonance. The recurrence is cheap even for a whole arch of glass.
  // A small attack blunts the first cycle. End each decay inside its own plate.
  function ring(at,span,hz,amp,pan=0,attack=.002) {
    const first=Math.round(at*sr),n=Math.min(Math.round(span*sr),l.length-first);
    const w=2*Math.PI*hz/sr,step=Math.exp(-4.6/n),a=2*Math.cos(w)*step,b=step*step;
    const left=Math.sqrt(1-pan),right=Math.sqrt(1+pan);
    let prev=-amp*Math.sin(w),now=0;
    for(let i=0;i<n;i++) {
      const s=now*Math.min(1,i/(sr*attack),(n-1-i)/480);
      l[first+i]+=s*left;r[first+i]+=s*right;
      const next=a*now-b*prev;
      prev=now;now=next;
    }
  }
  function stroke(start,span,hz,endHz,amp,pan=0,noise=0,attack=.002,fall=4.8) {
    const left=Math.sqrt(1-pan),right=Math.sqrt(1+pan);
    const first=Math.floor(start*sr),n=Math.min(Math.ceil(span*sr),l.length-first);
    const decay=Math.exp(-fall/n),speed=2*Math.PI/sr;
    let phase=0,wind=0,lp=0;
    for(let i=0;i<n;i++) {
      const p=1-i/n;
      phase+=(endHz+(hz-endHz)*p*p*p)*speed;
      wind+=.24*(random()-wind);lp+=.03*(wind-lp);
      const envelope=Math.min(1,i/(attack*sr),(n-1-i)*12/n)*amp;
      const s=envelope*(Math.sin(phase)*(1-noise)+noise*(wind-lp)*1.55);
      l[first+i]+=s*left;r[first+i]+=s*right;
      amp*=decay;
    }
  }
  // Independent left/right air. The moving low-pass opens as the card turns.
  function air(at,span,amp,pan,rise,cut) {
    const first=Math.round(at*sr),n=Math.min(Math.round(span*sr),l.length-first);
    const left=Math.sqrt(1-pan),right=Math.sqrt(1+pan);
    let wind=0,bass=0;
    for(let i=0;i<n;i++) {
      const p=i/(n-1),e=Math.min(p/rise,(1-p)/(1-rise));
      wind+=(.054+cut*e)*(random()-wind);bass+=.022*(wind-bass);
      const s=amp*e*(wind-bass);
      l[first+i]+=s*left;r[first+i]+=s*right;
    }
  }
  function facet(at,hz,amp,pan,span) {
    ring(at,span,hz,amp,pan);
    ring(at+.003,span*.54,hz*1.873,.38*amp,-pan*.54);
    ring(at+.011,span*.74,hz*1.017,.29*amp,-pan);
  }
  if(!level) {
    for(let i=0;i<5;i++){
      const pan=(i-2)*.31;
      stroke(i*.049,.22,1900,280,.109,pan,.87,.036);
      stroke(.251+i*.044,.17,275-i*22,64,.104,pan,.17);
    }
  }else{
    // The fingertip releases the same black titanium back on every card.
    stroke(0,.106,470,118,.21,0,.16);
    stroke(.006,.051,3740,2090,.086,.16,.41);
    if(level<5) {
      air(begin,face-begin,.108+level*.025,-.34,.5,.32);
      stroke(face-.006,.19,262+level*11,84,.153+level*.042);
    }
    if(level===1) {
      // A single ice edge.
      facet(face-.002,2327,.105,.27,.24);
    }else if(level===2){
      // The two suspended crescents close from opposite sides.
      air(edge,face-edge,.14,.61,.56,.21);
      facet(face-.004,1863,.094,-.57,.21);
      facet(face+.034,1921,.07,.57,.16);
    }else if(level===3){
      // Shorter, receding reflections along three stone steps.
      facet(face-.003,1363,.121,.27,.34);
      ring(face+.043,.17,1321,.055,-.68);
      ring(face+.097,.14,1288,.034,.69);
    }else if(level===4){
      // Thin waterfalls on opposite walls. The returning sound crosses
      // the gold gate after the facet, leaving the initial impact dry.
      air(begin+.08,end-begin-.08,.184,.62,.57,.17);
      air(edge-.04,end-edge,.142,-.61,.62,.24);
      facet(face-.003,974,.129,.26,.47);
      ring(face,.42,372,.117,0);
      ring(face+.037,.31,936,.058,-.73);
      ring(face+.086,.33,946,.037,.71);
      if(id==='twin4'||id==='pair4'){
        // A thin seam travels between the two separate cards.
        stroke(edge-.19,.34,1810,392,.113,-.73,.56,.08,1.7);
        stroke(edge-.03,.32,1713,407,.124,.73,.61,.08,1.7);
        facet(edge,1569,.072,-.25,.29);
      }
    }else{
      // Rising arch, eclipse at the edge, then a short intake. Leave room
      // for the existing prism recording, which enters at 1.57 seconds.
      stroke(.036,.47,128,38,.32);
      stroke(.088,.36,334,122,.132,-.22,.24);
      facet(.23,783,.067,.44,.69);
      stroke(begin-.38,.71,99,364,.097,0,.22,.49,1.3);
      for(const pan of [-.63,.63]){
        air(.24,edge-.34,.174,pan,.72,.19);
        stroke(.46,1.14,59,108,.092,pan,.18,.62,.64);
        air(edge+.09,face-edge-.104,.205,pan,.62,.34);
      }
      stroke(face-.005,.78,161,42,.428);
      stroke(face+.001,.315,284,95,.213,.08,.15);
      // Midrange contact survives a phone speaker. Two delayed walls
      // return the impact before the caustics move along the bridge.
      ring(face,.52,452,.119,-.12);
      facet(face+.012,1083,.082,.32,.89);
      stroke(face+.074,1.18,118,49,.13,.13,.09,.06);
      for(const side of [-1,1]) {
        const lag=side<0?.075:.119;
        stroke(face+lag,.72,312,76,.103,side*.78,.48);
        air(face+lag,1.01,.138,side*.85,.22,.23);
      }
      for(let i=0;i<9;i++){
        const pan=.73*Math.sin(i*1.53-.97),hz=1350+Math.abs(random())*1640;
        facet(face+.033+i*i*.022,hz,.048/(1+i*.26),pan,.84);
      }
    }
  }
  cache.set(id,buffer);
  return buffer;
}

// Contact, compression, then a quiet sustained vibration while held.
// Release, slide away, mute and blur close the same gate at the current level.
export function tension(audio,bus,level) {
  if(!audio?.createOscillator || audio.state!=='running')return;
  const t=audio.currentTime, env=audio.createGain(), sources=[];
  env.connect(bus);
  const vol=.028+level*.004;
  env.gain.setValueAtTime(0,t);
  env.gain.linearRampToValueAtTime(vol*1.9,t+.013);
  env.gain.linearRampToValueAtTime(vol*.48,t+.085);
  env.gain.linearRampToValueAtTime(vol,t+.56);
  env.gain.linearRampToValueAtTime(vol*.44,t+1.46);
  const base=174-level*17;
  function voice(start,end,mix,span){
    const osc=audio.createOscillator(),amp=audio.createGain();
    amp.gain.value=mix;osc.type='sine';
    osc.frequency.setValueAtTime(start,t);
    osc.frequency.exponentialRampToValueAtTime(end,t+span);
    osc.connect(amp);amp.connect(env);osc.start(t);sources.push(osc);
  }
  voice(base*.83,base,1,.54);
  voice(base*2,base*2+3,.48,.54);
  voice(920+level*37,base*3.08,.22,.54);
  if(level===4)voice(498,base*3.12,.2,.67);
  if(level===5){
    voice(base*2.86,base*3.05,.26,.79);
    voice(base*6.1,base*5.83,.13,1.32);
  }
  return ()=>{
    if(!sources.length)return;
    const at=audio.currentTime;
    if(env.gain.cancelAndHoldAtTime)env.gain.cancelAndHoldAtTime(at);
    else{
      const v=env.gain.value;
      env.gain.cancelScheduledValues(at);env.gain.setValueAtTime(v,at);
    }
    env.gain.linearRampToValueAtTime(0,at+.05);
    for(const s of sources)s.stop(at+.056);
    sources.length=0;
  };
}
