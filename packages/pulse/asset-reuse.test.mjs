import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {collectPwaWeb} from './transactions.mjs';
import {transactionShellStyles} from './release.mjs';

test('only omit reviewed simulation classes, retaining mixed, dynamic and unknown selectors', async () => {
  const sources=await Promise.all(['market','activity','account'].map(name=>
    readFile(new URL('./js/'+name+'.js',import.meta.url),'utf8')));
  for (const name of ['m-demo','world-desk','starter-info','flow-live','joint-limits','vault-tools','squad-invitation']) {
    assert.ok(sources.some(source=>source.includes(name)),name);
    const rule='.'+name+' b{color:red}';
    const keep='.other,.'+name+' b{color:green}.m-page:not(.'+name+'){color:white}.world-unknown{color:snow}';
    assert.equal(transactionShellStyles(rule+keep,'',true),keep);
    for (const code of [name,name.split('-')[0]+'-${part}'])
      assert.equal(transactionShellStyles(rule+keep,code,true),rule+keep);
  }
});

test('poster, catalog, card preload and worker share the current content hashes', async () => {
  const files=await collectPwaWeb();
  const css=files.get('live.css'),live=files.get('live.js'),html=files.get('index.html');
  const versions=JSON.parse(files.get('_worker.js').match(/^const VERSIONS = (.+);$/m)[1]);
  const paths=['foil/deal.webp','foil/rare.webp','foil/rare-2x.webp','foil/rare-3x.webp',
    'foil/rare-2x.avif','foil/rare-3x.avif','foil/rare-t4.webp','foil/rare-t5.webp','foil/crystal.webp','chests/cases.webp',...[0,1,2,3].map(n=>'chests/realm-'+n+'.webp')];
  for (const path of paths) {
    const version=createHash('sha256').update(files.get(path)).digest('hex').slice(0,16);
    const key=path+'?v='+version;
    assert.equal(versions['/'+path],version);
    assert.ok(css.includes('url('+key+')'),path);
    if (!path.startsWith('foil/rare') && path!=='foil/crystal.webp') assert.ok(live.includes('"/'+key+'"'),path);
    assert.ok(!live.includes('"/'+path+'"'),path);
    if (path==='foil/deal.webp') assert.ok(html.includes('data-art="./'+key+'"'));
    if (path==='foil/rare.webp') assert.ok(html.includes('data-rare="./'+key+'"'));
  }
  // Each catalog selects a single shared sky via CSS, never a script or document preload.
  for (const path of ['chests/orbits.avif','chests/orbits.webp']) {
    const hash=createHash('sha256').update(files.get(path)).digest('hex').slice(0,16);
    assert.equal(versions['/'+path],hash);
    assert.ok(css.includes('url('+path+'?v='+hash+')'));
    assert.ok(!html.includes(path) && !live.includes(path));
  }
  // Motion is a progressive enhancement, never a render-blocking link.
  const motion='chests/motion.css',sheet=files.get(motion);
  const fingerprint=createHash('sha256').update(sheet).digest('hex').slice(0,16);
  assert.equal(versions['/'+motion],fingerprint);
  assert.ok(live.includes(motion+'?v='+fingerprint));
  assert.ok(!html.includes(motion)&&!css.includes(motion));
  assert.ok(JSON.parse(files.get('_worker.js').match(/^const PUBLIC = new Set\((\[.*\])\);$/m)[1]).includes('/'+motion));
  assert.doesNotMatch(sheet,/@import|url\(/);
  // The old concatenated "/chests/realm-" URL triggered the m- dynamic class guard.
  assert.doesNotMatch(css,/(?:^|[{}])\.(?:m-reveal|m-order|world-desk|flow-live)\{/);
  assert.ok(css.includes('.m-chest-art'));
  assert.ok(css.includes('.box-case'));
});
