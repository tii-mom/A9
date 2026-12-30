import test from 'node:test';
import assert from 'node:assert/strict';
import {foley,tension} from './foley.js';
import {beats,manualBeats,plan} from './deal.js';

// The production generator only needs the standard two-channel buffer API.
// No device, codecs or network required to run these sample-level checks.
class Stereo {
  constructor(options) {
    Object.assign(this,options);
    this.data=Array.from({length:this.numberOfChannels},()=>new Float32Array(this.length));
  }
  getChannelData(i){return this.data[i]}
}
const rate=48000;
function stats(plate,from=0,to=plate.length/rate) {
  let peak=0,at=0,power=0,diff=0,n=0;
  const [l,r]=plate.data;
  for(let i=Math.round(from*rate);i<Math.min(l.length,Math.round(to*rate));i++){
    const high=Math.max(Math.abs(l[i]),Math.abs(r[i]));
    if(high>peak){peak=high;at=i/rate}
    power+=l[i]**2+r[i]**2;
    diff+=(l[i]-r[i])**2;
    n++;
  }
  return {peak,at,rms:Math.sqrt(power/(2*n)),width:Math.sqrt(diff/n)};
}
test('live and exported plates land face-on, with stereo headroom and no cut tails',async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'AudioBuffer');
  Object.defineProperty(globalThis,'AudioBuffer',{value:Stereo,configurable:true});
  t.after(()=>{
    if(previous)Object.defineProperty(globalThis,'AudioBuffer',previous);
    else delete globalThis.AudioBuffer;
  });
  const ids=['deal0','touch1','touch2','touch3','touch4','touch5','twin4','hand1','hand2','hand3','hand4','pair4'];
  for(const id of ids){
    const plate=foley(id);
    assert.equal(foley(id),plate);
    assert.equal(plate.sampleRate,rate);
    assert.equal(plate.numberOfChannels,2);
    const {peak,at,rms,width}=stats(plate);
    assert.ok(peak>.1&&peak<.85&&rms>.01&&width>.002,id);
    for(const arr of plate.data){
      assert.equal(arr[0],0);
      assert.equal(arr.at(-1),0);
    }
    if(id==='deal0')continue;
    const timing=(/^(hand|pair)/.test(id)?manualBeats:beats)[Number(id.at(-1))];
    const [,face,end]=timing;
    assert.ok(Math.abs(plate.length/rate-end-.05)<.0001,id);
    assert.ok(Math.abs(at-face)<.024,id+' face offset '+(at-face));
  }
  await t.test('T4 crossing seam and T5 eclipse have separate time signatures',()=>{
    for(const [single,twin,table] of [['touch4','twin4',beats],['hand4','pair4',manualBeats]]){
      const edge=(table[4][0]+table[4][1])/2;
      assert.ok(stats(foley(twin),edge,edge+.08).rms>stats(foley(single),edge,edge+.08).rms*1.2);
    }
    const plate=foley('touch5'),[begin,face]=beats[5],edge=(begin+face)/2;
    assert.ok(stats(plate,edge-.05,edge+.05).rms<.001);
    assert.ok(stats(plate,face,face+.1).rms>.12);
    assert.ok(stats(plate,face+1.35,face+1.55).width>.003);
  });
  await t.test('rapid five-position one-tap overlaps stay below the playback ceiling',()=>{
    for(const level of [1,2]){
      const board=plan([[String(level),10]],0,false,()=>.51);
      assert.equal(board.all(0),true);
      assert.equal(board.shots.length,5);
      const mix=new Stereo({numberOfChannels:2,length:Math.ceil((board.finish+.06)*rate)});
      for(const s of board.shots){
        const plate=foley('touch'+s.level);
        for(const ch of [0,1]){
          const out=mix.data[ch],src=plate.data[ch],offset=Math.round(s.at*rate);
          for(let i=0;i<src.length;i++)out[i+offset]+=.74*src[i];
        }
      }
      assert.ok(stats(mix).peak<.85);
    }
  });
});

test('pressure sustains until released, then fades once even on a cancelled press',()=>{
  assert.equal(tension({state:'suspended'},null,5),undefined);
  for(const hold of [true,false]){
    for(const level of [1,2,3,4,5]){
      const events=[],stops=[];
      const parameter={
        value:0,
        setValueAtTime(v){this.value=v},
        linearRampToValueAtTime(v,t){events.push([v,t])},
        exponentialRampToValueAtTime(){},
        cancelScheduledValues(t){events.push(['cancel',t])},
        cancelAndHoldAtTime:hold?t=>events.push(['hold',t]):undefined
      };
      const ctx={
        currentTime:0,state:'running',
        createGain(){return {gain:{...parameter},connect(){}}},
        createOscillator(){return {frequency:{...parameter},connect(){},start(){},stop(t){stops.push(t)}}}
      };
      const release=tension(ctx,{},level);
      assert.ok(events.at(-1)[0]>0);
      ctx.currentTime=hold?6.2:.019;
      assert.deepEqual(stops,[]);
      release();release();
      assert.deepEqual(events.at(-2),[hold?'hold':'cancel',ctx.currentTime]);
      assert.deepEqual(events.at(-1),[0,ctx.currentTime+.05]);
      assert.equal(stops.length,level<4?3:level);
      assert.ok(stops.every(t=>t===ctx.currentTime+.056));
    }
  }
});
