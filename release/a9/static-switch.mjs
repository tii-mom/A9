// Build local Worker files only. There is deliberately no deployment command here.
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const sites = [
  ['web','A9-first','https://a9.lat'],
  ['mini','Mini','https://app.a9.lat'],
];
const digest = bytes => hash('sha256',bytes);
const version = bytes => digest(bytes).slice(0,16);

export function planSwitch(source, publish, ids) {
  const [header,...rest] = source.split('\n');
  const prior = JSON.parse(header.match(/^const STATIC_VERSIONS = (.+);$/)[1]);
  const bridge = structuredClone(prior), next = structuredClone(prior);
  const checks = [];
  const slot = prior.web.length + 1;
  assert.equal(prior.mini.length+1,slot);
  const line = n => '        if (versions[url.search] === '+n+') destination = config['+(n-1)+'];';
  const body = rest.join('\n');
  assert.equal(body.split(line(slot-1)).length,2);
  assert(!body.includes(line(slot)));
  const dispatch = body.replace(line(slot-1),line(slot-1)+'\n'+line(slot));
  let promoted = dispatch;
  for (const [key,dir,origin] of sites) {
    assert.match(ids[key],/^[0-9a-f]{8}$/);
    const suffix = '.a9-v175-prod-'+key+'.pages.dev';
    const target = 'https://'+ids[key]+suffix;
    const prefix = 'var '+key.toUpperCase()+' = "';
    const old = body.split(prefix)[1].split('"')[0];
    assert.match(old.slice(0,16),/^https:\/\/[0-9a-f]{8}$/);
    assert.equal(old.slice(16),suffix);
    assert.notEqual(old,target);
    const read = path => readFileSync(join(publish,dir,path));
    const manifest = JSON.parse(read('_worker.js').toString().match(/const VERSIONS = ([^\n;]+);/)[1]);
    const html = read('index.html');
    const previous = {}, updated = {};
    bridge[key].push(target);
    next[key].push(old);
    promoted = promoted.replace(prefix+old+'"',prefix+target+'"');
    for (const [path,refs] of Object.entries(prior[key][0])) {
      for (const [query,n] of Object.entries(refs)) {
        assert(Number.isInteger(n) && n>0 && n<slot);
        if (n !== 1) continue;
        assert(Object.hasOwn(manifest,path), 'missing active asset '+path);
        previous[path] = query;
        next[key][0][path][query] = slot;
      }
    }
    for (const [path,id] of Object.entries(manifest)) {
      assert.match(path,/^\/[a-zA-Z0-9_./-]+$/);
      assert(!path.includes('..') && !path.includes('//'));
      assert.equal(version(read(path)),id,path);
      const query = '?v='+id;
      updated[path] = query;
      // Existing pins keep their exact upstream until the HTML changes.
      (bridge[key][0][path] ??= {})[query] ??= slot;
      (next[key][0][path] ??= {})[query] = 1;
    }
    for (const p of ['/live.css','/live.js']) {
      assert(previous[p] && updated[p] && html.includes(p.slice(1)+updated[p]),dir+p);
    }
    checks.push({origin,target,previous,updated,html:digest(html)});
  }
  const render = (pins,code) => 'const STATIC_VERSIONS = '+JSON.stringify(pins)+';\n'+code;
  return {bridge:render(bridge,dispatch),promote:render(next,promoted),checks};
}

async function get(url) {
  const r = await fetch(url,{credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
  assert.equal(r.status,200,url+' HTTP '+r.status);
  assert(r.headers.has('content-security-policy'),url+' CSP');
  return Buffer.from(await r.arrayBuffer());
}

export async function checkSwitch(plan, phase, read=get, pause=wait) {
  assert(['bridge','promote'].includes(phase));
  const preparing = phase==='bridge';
  for (let pass=0;pass<(preparing ? 1 : 2);pass++) {
    if (pass) await pause(120000);
    for (const {origin,target,previous,updated,html} of plan.checks) {
      const base = preparing ? target : origin;
      const index = await read(base+'/');
      if (preparing) assert.equal(digest(index),html,base);
      else for (const p of ['/live.css','/live.js']) assert(index.includes(p.slice(1)+previous[p]),base+p);
      const paths = new Set();
      for (const [path,q] of Object.entries(updated)) {
        if (!preparing && q===previous[path] && !['/live.css','/live.js'].includes(path)) continue;
        paths.add(path+q);
        if (!preparing && previous[path]) paths.add(path+previous[path]);
      }
      for (const path of paths) {
        const bytes = await read(base+path);
        assert.equal(version(bytes),path.split('?v=')[1],base+path);
      }
    }
  }
  return plan[phase];
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [phase,source,publish,web,mini,out,...extra] = process.argv.slice(2);
  assert(out && !extra.length,'bridge|promote prior-edge.mjs publish web-id mini-id output.mjs');
  const plan = planSwitch(readFileSync(source,'utf8'),publish,{web,mini});
  if (phase==='promote') await checkSwitch(plan,'bridge');
  writeFileSync(out,await checkSwitch(plan,phase),{flag:'wx'});
}
