// Offline authoring only. Render reviewed reward rows, never an account or
// an order. WebKit draws the shipped player on an exact 30 Hz clock. Its
// actual AudioBufferSource start, crop and gain events run offline at 48 kHz.
// node packages/pulse/render-realms.mjs <output folder> [filter] [workers]
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {resolve,dirname,basename} from 'node:path';
import {mkdir,writeFile,mkdtemp,rm,copyFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {BLIND_CHEST_TIERS,BLIND_CHEST_HISTORY} from '../../backend/src/paid-chest-rewards.mjs';
import {cutFor} from './js/realm-clips.js';

const {webkit}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const root=dirname(fileURLToPath(import.meta.url));
const [output,filter='',parallel='1']=process.argv.slice(2);
assert(output && /^[1-4]$/.test(parallel),'expected path and optionally a filter and 1 to 4 workers');
const dir=resolve(output);
await mkdir(dir,{recursive:true});
const jobs=new Map();
for(const pack of [...BLIND_CHEST_HISTORY,...BLIND_CHEST_TIERS]){
  for(const reward of pack.blindRewards) {
    const item={skuId:pack.skuId,reward};
    const name=basename(cutFor(item));
    if(filter==='plain'?!name.includes('t5x'):name.includes(filter))jobs.set(name,item);
  }
}
assert(jobs.size>0);
const browser=await webkit.launch();
async function render(name,{skuId,reward}){
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true});
  const scratch=await mkdtemp(resolve(dir,'.cut-'));
  const temp=resolve(scratch,name),audio=resolve(scratch,'audio.pcm'),errors=[];
  let encoder;
  try{
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>{
      const u=new URL(r.request().url());
      if(u.origin!=='https://a9.invalid'||r.request().method()!=='GET')return r.abort();
      if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="UTF-8"><style>@font-face{font-family:Rubik;src:url(/fonts/rubik-ui.woff2);font-weight:100 900}</style><body></body>'});
      if(!/^\/(fonts|box-film|chests|foil)\/[a-z0-9.-]+$|^\/mark\.svg$/i.test(u.pathname))return r.abort();
      return r.fulfill({path:resolve(root,u.pathname.slice(1))});
    });
    await page.goto('https://a9.invalid/');
    await page.evaluate(async item=>{
      const film=await import('/box-film/player.js');
      await document.fonts.load('600 40px Rubik');
      const track=new OfflineAudioContext(2,48000*16,48000);
      let sources=0;
      const ready=[];
      window.AudioContext=class {
        state='running';currentTime=0;destination=track.destination;
        createGain(){return track.createGain()}
        createBufferSource(){sources++;return track.createBufferSource()}
        decodeAudioData(bytes){const b=track.decodeAudioData(bytes);ready.push(b);return b}
        async close(){}
      };
      let now=0,seq=0;
      const queue=new Map();
      performance.now=()=>now;
      window.requestAnimationFrame=fn=>{queue.set(++seq,fn);return seq};
      window.cancelAnimationFrame=id=>queue.delete(id);
      const screen=document.createElement('canvas');
      screen.width=720;screen.height=1280;
      const c=screen.getContext('2d'),layer=()=>document.querySelector('[data-a9-film]')?.shadowRoot;
      window.renderAudio=async()=>{
        await Promise.all(ready);
        const mix=await track.startRendering();
        const l=mix.getChannelData(0),r=mix.getChannelData(1);
        const buffer=new Int16Array(l.length*2);
        let peak=0;
        for(let i=0;i<l.length;i++){
          peak=Math.max(peak,Math.abs(l[i]),Math.abs(r[i]));
          buffer[i*2]=Math.round(l[i]*32767);buffer[i*2+1]=Math.round(r[i]*32767);
        }
        const bytes=new Uint8Array(buffer.buffer);
        let s='';
        for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.subarray(i,i+16384));
        return {sources,peak,pcm:btoa(s)};
      };
      const shown=new Set();
      const fill=CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText=function(label,...rest){
        if(this.canvas.isConnected)shown.add(String(label));
        return fill.call(this,label,...rest)
      };
      window.drawFrame=i=>{
        now=i*1000/30;
        const callbacks=[...queue.values()];queue.clear();callbacks.forEach(fn=>fn(now));
        const scene=layer(),stage=scene?.querySelector('canvas');
        if(!stage)throw Error('no scene: '+window.ended);
        c.drawImage(stage,0,0,720,1280);
        c.save();c.scale(4/3,4/3);
        const text=(s,x,y,size,w,color,align='left')=>{
          c.font=w+' '+size+'px Rubik,"PingFang SC",sans-serif';c.fillStyle=color;c.textAlign=align;c.fillText(s,x,y)
        };
        const logo=scene.querySelector('img');
        if(logo?.naturalWidth)c.drawImage(logo,27,32,27,34);
        text('A9',61,58,27,680,'#fff');
        text('奖励回放',118,57,18,520,'#e0f2ed');
        text('REPLAY',509,56,15,580,'#def8ec','right');
        c.restore();
        const end=scene.querySelector('[data-cue]')?.hidden===false;
        return {jpg:screen.toDataURL('image/jpeg',.96).split(',')[1],end,labels:end?[...shown]:null};
      };
      film.reveal({items:[item],lang:'zh',replay:true,exportCut:true}).then(s=>window.ended=s);
    },{skuId,...reward});
    await page.waitForFunction(()=>window.ended||document.querySelector('[data-a9-film]')?.shadowRoot.querySelector('output.off'),null,{polling:30,timeout:8000});
    assert.equal(await page.evaluate(()=>window.ended),undefined,name);
    const {pcm,peak,sources}=await page.evaluate(()=>window.renderAudio());
    assert(peak>.03 && peak<1 && sources>=3,name+' audio '+JSON.stringify({peak,sources}));
    await writeFile(audio,Buffer.from(pcm,'base64'));
    encoder=spawn('ffmpeg',['-v','error','-f','image2pipe','-c:v','mjpeg','-framerate','30','-i','pipe:0',
      '-f','s16le','-ar','48000','-ac','2','-i',audio,'-map','0:v','-map','1:a','-pix_fmt','yuv420p',
      '-c:v','libx264','-crf','20','-preset','fast','-threads','2','-maxrate','4400k','-bufsize','6400k',
      '-c:a','aac','-b:a','160k','-shortest','-movflags','+faststart','-map_metadata','-1',temp],{stdio:['pipe','inherit','inherit']});
    const done=once(encoder,'close');
    let end=0;
    const send=async frame=>{if(!encoder.stdin.write(frame))await once(encoder.stdin,'drain')};
    for(let i=0;i<452;i++){
      const {jpg,labels,end:final}=await page.evaluate(j=>window.drawFrame(j),i);
      const frame=Buffer.from(jpg,'base64');
      await send(frame);
      if(!final)continue;
      assert(labels.includes('+'+(BigInt(reward.a9Raw)/1000000000n).toLocaleString('en-US')),name+' A9 mismatch');
      if(skuId==='chest_v3_pulse2'){
        assert(labels.includes('最高 5,000 A9')&&!labels.includes('最高 12,500 A9'),name+' V11 cap');
      }
      for(const {tier} of reward.cards)assert(labels.includes(tier),name+' missing '+tier);
      assert.equal(labels.includes('T5'),reward.cards.some(c=>c.tier==='T5'),name);
      end=i+1;
      const hold=Math.max(240-end,Math.min(34,Math.max(22,428-end)));
      for(let j=0;j<hold;j++)await send(frame);
      break;
    }
    encoder.stdin.end();
    assert(end>0 && (await done)[0]===0,name+' render');
    assert.deepEqual(errors,[]);
    const {streams}=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height,r_frame_rate,sample_rate,channels,duration','-of','json',temp]));
    const [v,a]=streams;
    assert(v.codec_name==='h264' && v.width===720 && v.height===1280 && v.r_frame_rate==='30/1' &&
      a.codec_name==='aac' && a.channels===2 && a.sample_rate==='48000' && Math.abs(v.duration-a.duration)<.08);
    await copyFile(temp,resolve(dir,name),constants.COPYFILE_EXCL);
    console.log(JSON.stringify({name,sources,peak,end,video:v.duration,audio:a.duration}));
  }finally{
    if(encoder && encoder.exitCode===null)encoder.kill();
    await page.close();
    await rm(scratch,{recursive:true,force:true});
  }
}
async function worker(){
  while(jobs.size){
    const [name,item]=jobs.entries().next().value;
    jobs.delete(name);
    await render(name,item);
  }
}
try{await Promise.all(Array.from({length:Number(parallel)},worker))}finally{await browser.close()}
