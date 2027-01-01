// Verify the immutable art as decoded and painted, not just the file sizes.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';
import {collectProductionPair} from './transactions.mjs';
import {cardFace} from './js/primitives.js';
import {windows} from './box-film/plate.js';
const {chromium,webkit}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const files=await collectProductionPair();
const printNames=['foil/deal.webp','foil/rare.webp'];
const detailNames=['foil/rare-t4.webp','foil/rare-t5.webp'];
const combined='foil/crystal.webp';
const version=(f,name)=>name+'?v='+hash(f.get(name)).slice(0,16);
const source=await readFile(new URL('./'+combined,import.meta.url));

test('both surfaces bind identical fallback art and the same shared printable scenes under the existing traffic cap', t=>{
  for(const [name,f] of Object.entries(files)){
    const html=f.get('index.html'),css=f.get('live.css'),client=f.get('live.js');
    const sizes=printNames.map(key=>f.get(key).length);
    assert.ok(f.get(combined).equals(source));
    assert.ok(sizes[0]<source.length/2 && sizes[0]+sizes[1]<=source.length*1.02);
    for(const [i,n] of printNames.entries()){
      const url=version(f,n);
      assert.ok(f.get(n).equals(files.web.get(n)));
      assert.ok(html.includes((i?'data-rare':'data-art')+'="./'+url+'"'));
      assert.ok(css.includes('url('+url+')'));
      if(!i) assert.ok(client.includes('"/'+url+'"'));
      assert.ok(JSON.parse(f.get('_worker.js').match(/^const PUBLIC = new Set\((\[.*\])\);$/m)[1]).includes('/'+n));
    }
    const compact=['foil/rare-2x.webp','foil/rare-3x.webp'].map(key=>{
      assert.ok(css.includes('url('+version(f,key)+')'));
      assert.ok(f.get(key).equals(files.web.get(key)));
      return f.get(key).length;
    });
    assert.ok(compact[0]<100000 && compact[1]<200000);
    const modern=['foil/rare-2x.avif','foil/rare-3x.avif'].map(key=>{
      assert.ok(css.includes('url('+version(f,key)+')'));
      return f.get(key).length;
    });
    const detail=detailNames.map(key=>{
      assert.ok(css.includes('url('+version(f,key)+')'));
      assert.ok(f.get(key).equals(files.web.get(key)));
      return f.get(key).length;
    });
    // Even after a first zoom, neither AVIF density may cost more
    // than the original shared rare print. Check both zoom orders.
    for(const image of modern)for(const tier of detail)assert.ok(image+tier<sizes[1]);
    assert.ok(compact.every(bytes=>bytes<sizes[1]));
    if(name!=='mini')continue;
    // The high-resolution sheets stay available as a fallback. In the
    // transaction client only the shared drawing code is sent to ordinary
    // lists, and the existing moving glass arrives on the first detail.
    const bytes=names=>names.reduce((n,path)=>n+gzipSync(f.get(path)).length,0);
    const print=bytes(['box-film/scenes.js','box-film/plate.js']);
    const lens=bytes(['box-film/crystal.js','box-film/emerald.js','box-film/eclipse.js']);
    const start=bytes(['index.html','live.css','finish.css','live.js','mark.svg'])+
      f.get('fonts/rubik-ui.woff2').length+print;
    const trade=bytes(['account-actions.js']);
    const stake=bytes(['stake-actions.js']);
    const vault=bytes(['vault-actions.js']);
    const list=start+trade+stake+vault;
    const enlarged=list+lens;
    assert.ok(print<16000 && enlarged<579939 && start<338511);
    assert.ok(!/base64,|openai|abcase|abwindow/.test(f.get('box-film/scenes.js')));
    t.diagnostic(JSON.stringify({start,trade,stake,vault,print,lens,list,enlarged,legacy:[sizes,compact,modern,detail]}));
  }
});

for (const engine of [chromium,webkit]) test(engine.name()+' · the delivery sheets retain every visible tier pixel at chip, deal and detail sizes', async t=>{
  const f=files.mini;
  const host='https://cards.invalid/';
  const browser=await engine.launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({viewport:{width:1120,height:1040},reducedMotion:'reduce'});
  const widths=[18,24,32,40,68,74,111,154,210,360];
  const faces=windows.slice(1).map((_,i)=>cardFace('T'+(i+1),10n**BigInt(i+11)));
  const rows=widths.map(w=>'<section>'+faces.map(face=>'<div style="width:'+w+'px">'+face+'</div>').join('')+'</section>').join('');
  const html='<html data-mini data-theme="dark"><head><link rel="stylesheet" href="/live.css"><style>body{margin:0}section{display:flex;gap:8px;margin-bottom:12px;width:max-content}</style></head><body>'+rows+'</body></html>';
  const types={css:'text/css',webp:'image/webp',svg:'image/svg+xml',woff2:'font/woff2'};
  await p.route('**/*',r=>{
    const url=new URL(r.request().url()),key=url.pathname.slice(1);
    if(url.origin+'/'!==host)return r.abort();
    if(!key)return r.fulfill({contentType:'text/html',body:html});
    if(!f.has(key))return r.abort();
    return r.fulfill({contentType:types[key.split('.').pop()],body:f.get(key)});
  });
  await p.goto(host);
  const check=await p.evaluate(async ({names,cuts,widths})=>{
    const sheets=await Promise.all(names.map(async src=>{
      const img=new Image();img.src=src;await img.decode();
      const canvas=document.createElement('canvas');
      canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      ctx.drawImage(img,0,0);return ctx;
    }));
    await document.fonts.ready;
    // Draw through identical canvas paths. Full-page screenshots also
    // contain browser-specific mipmap selection, font and painter state.
    const scratch=document.createElement('canvas');
    const scale=scratch.getContext('2d',{willReadFrequently:true});
    function render(sheet,rect) {
      scale.drawImage(sheet.canvas,...rect,0,0,scratch.width,scratch.height);
      return scale.getImageData(0,0,scratch.width,scratch.height).data;
    }
    return cuts.map(([x,y,w,h],i)=>{
      const a=sheets[0],index=i>=3?i:1,b=sheets[index];
      // Include the original footer and ten pixels outside each crop for antialiasing.
      const size=[x-10,y-10,w+20,h+20];
      const pixels=a.getImageData(...size).data, copy=b.getImageData(...size).data;
      if(i>=3){
        const full=sheets[2].getImageData(...size).data;
        if(!pixels.every((v,k)=>v===full[k]))throw Error('Film print differs from original');
      }
      const rect=[x,y,w,h];
      const matches=widths.every((width,j)=>{
        const el=document.querySelectorAll('.pass-'+(i+1)+' .emblem')[j];
        if(!getComputedStyle(el).backgroundImage.includes(names[index]))return false;
        scratch.width=width;scratch.height=Math.round(width/.72);
        const left=render(a,rect),right=render(b,rect);
        return left.every((v,k)=>v===right[k]);
      });
      return [b.canvas.width,b.canvas.height,pixels.every((v,k)=>v===copy[k]),matches];
    });
  },{names:[combined,...printNames,...detailNames].map(n=>version(f,n)),cuts:windows.slice(1),widths});
  assert.deepEqual(check,faces.map(()=>[1122,1402,true,true]));
  // A film receipt and its enlargement share the already decoded film's
  // URL. A vault detail on the same page still uses its individual tier.
  const prints=await p.evaluate(cards=>{
    const images=[];
    for(const group of ['realm-receipt','realm-inspect','detail-face']){
      const root=document.createElement('div');
      root.className=group;
      root.innerHTML=cards.join('');
      document.body.append(root);
      images.push([...root.querySelectorAll('.emblem')].map(el=>
        getComputedStyle(el).backgroundImage.match(/url\("([^"]+)"\)/)?.[1]));
      root.remove();
    }
    return images;
  },faces.slice(3));
  const shared=[1,2].map(()=>host+version(f,printNames[1]));
  assert.deepEqual(prints,[shared,shared,detailNames.map(name=>host+version(f,name))]);
  t.diagnostic(JSON.stringify({widths,tiers:check.length}));
});
