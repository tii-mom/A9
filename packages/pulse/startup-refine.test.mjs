import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {Script} from 'node:vm';
import {transactionShellStyles} from './release.mjs';

const early = new Script(await readFile(new URL('./js/early-read.js',import.meta.url),'utf8'));
function start(url, {hidden=false, online=true, transaction=true, Image, mini=false, wait=0, ready=false, navigate=false}={}) {
  const links=[], requests=[];
  const root={lang:'zh-CN',dataset:{theme:'dark'}};
  if (mini) root.dataset.mini='';
  const styles={};
  const meta={content:'#03090c'};
  const sheet={disabled:false,media:''};
  let change;
  const document=Object.assign(new EventTarget(),{
    documentElement:root, hidden, head:{append:link=>links.push(link)},
    createElement:()=>({}), currentScript:{dataset:transaction ? {art:'./foil/crystal.webp?v=stamp'} : {}},
    querySelector:selector=>selector==='link[data-finish]' ? sheet :
      selector==='link[as=style]' ? styles : selector==='.tx-quest .emblem' ? ready : meta,
  });
  const window=Object.assign(new EventTarget(),{location:new URL(url,'https://local.invalid')});
  early.runInNewContext({
    document,window,Image,navigator:{onLine:online},URLSearchParams,AbortController,
    performance:{now:()=>0,getEntriesByType:()=>[{fetchStart:10,responseStart:wait+10}]},setTimeout,clearTimeout,
    MutationObserver:class {
      constructor(callback){change=callback;}
      observe(node,options){
        assert.equal(node,mini ? root : document.head);
        assert.equal(options.subtree,mini);
      }
      disconnect(){change=null;}
    },
    fetch:async path=>{requests.push(path);return {ok:false};},
  });
  change?.();
  assert.ok(!change,'theme handoff must release the head observer');
  if (styles.onload) {
    assert.deepEqual(links,[]);
    assert.deepEqual(requests,['/api/config','/api/rounds']);
    if (navigate) window.location.hash='#/market';
    styles.onload();
    links[0]?.onload?.();
  }
  window.dispatchEvent(new Event('pagehide'));
  return {links,requests,root,meta,sheet};
}

test('head uses the requested theme and language before the main module, even offline',()=>{
  for (const options of [{online:false},{hidden:true}]) {
    const {links,requests,root,meta,sheet}=start('?theme=light&lang=en',options);
    assert.equal(root.lang,'en');
    assert.equal(root.dataset.theme,'light');
    assert.equal(meta.content,'#f4f7f4');
    assert.equal(sheet.disabled,false);
    assert.equal(sheet.media,'not all');
    assert.deepEqual(links,[]);
    assert.deepEqual(requests,[]);
  }
  const {root,meta,sheet}=start('?theme=dark&lang=zh');
  assert.equal(root.lang,'zh-CN');
  assert.equal(root.dataset.theme,'dark');
  assert.equal(meta.content,'#03090c');
  assert.equal(sheet.disabled,false);
  assert.equal(sheet.media,'');
});

test('only unambiguous Quest visits prioritize the atlas, public team pages stay static',()=>{
  for(const url of ['?lang=en#/round','?theme=dark','?sku=example#/round']) {
    const {links}=start(url);
    assert.equal(links.length,1);
    assert.equal(links[0].href,'./foil/crystal.webp?v=stamp');
    assert.equal(links[0].fetchPriority,'high');
  }
  for(const url of ['?sku=example','?startapp=shop_example','?tgWebAppStartParam=a9_vault',
    '?start=a9_market','#/market','#/rewards','#/team']) {
    const {links,requests}=start(url);
    assert.deepEqual(links,[],url);
    assert.deepEqual(requests,['/api/config','/api/rounds'],url);
  }
  assert.deepEqual(start('#/team',{transaction:false}).requests,[]);
});

test('prune only required demo classes, keeping live, negative, mixed and dynamic variants',()=>{
  const demo='#app .m-page.m-compact .blind-grid{gap:3px}#modal .joint-quote{color:red}'+
    'main .quest-heading .try-round span{margin:0}.quest-grid .progress-overview{display:block}';
  const keep='#app .m-page:not(.m-compact) .blind-grid{gap:8px}#modal :is(.joint-quote,.receipt){color:blue}'+
    '.try-round,.quest-entry{display:grid}.quest-grid:has(.progress-overview){height:auto}';
  assert.equal(transactionShellStyles(demo+keep,'',true),keep);
  for(const code of ['m-compact joint-quote try-round progress-overview',
    'm-${layout} joint-${state} try-${page} progress-${key}'])
    assert.equal(transactionShellStyles(demo+keep,code,true),demo+keep);
});


test('Quest decodes the exact preloaded sheet once without delaying public reads or other entries',async()=>{
  const urls=[];
  class Image {
    decode(){urls.push(this.src);return Promise.reject(new Error('decode unavailable'));}
  }
  const main=start('#/round',{Image});
  assert.deepEqual(urls,[main.links[0].href]);
  assert.deepEqual(main.requests,['/api/config','/api/rounds']);
  for(const options of [{transaction:false},{hidden:true},{online:false}])start('/',{Image,...options});
  for(const url of ['?sku=test','?startapp=shop','#/rewards','#/market'])start(url,{Image});
  await Promise.resolve();
  assert.equal(urls.length,1);
  assert.equal(start('/',{Image:class {}}).requests.length,2);
});

test('Mini gives controls a head start on slow loads and shares the correct atlas on fast loads',()=>{
  const urls=[];
  class Image {
    decode(){urls.push(this.src);return Promise.resolve();}
  }
  const slow={mini:true,wait:80,Image};
  const early=start('?theme=light#/round',slow);
  assert.equal(early.sheet.media,'not all');
  assert.deepEqual(urls,[early.links[0].href]);
  assert.equal(start('#/round',{...slow,ready:true}).links.length,1);
  assert.equal(start('#/round',{...slow,navigate:true}).links.length,0);
  assert.equal(start('?startapp=shop',slow).links.length,0);
  assert.equal(urls.length,1);
  for(const options of [{wait:5},{mini:false}]) {
    const fast=start('#/round',{...slow,...options,ready:true});
    assert.equal(fast.links.length,1);
    assert.equal(urls.at(-1),fast.links[0].href);
  }
  assert.equal(urls.length,3);
});
