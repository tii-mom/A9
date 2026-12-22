import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import test from 'node:test';

const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');
const sheets=(await readdir(root,{recursive:true})).filter(path=>path.endsWith('.css')&&!path.includes('node_modules/'));

test('Pulse shares the A9 mark palette across Web and Mini',async()=>{
  const logo=await read('mark.svg');
  assert.match(logo,/fill="#31f92e"/i);
  assert.match(logo,/fill="#04090c"/i);
  const css=await read('style.css');
  const dark=css.match(/:root\s*\{([^}]+)\}/)[1];
  const light=css.match(/:root\[data-theme=light\]\s*\{([^}]+)\}/)[1];
  for(const value of ['--green:#31f92e','--bg:#03090c','--accent:var(--green)','--limebg:#112c1a'])
    assert.ok(dark.split(';').includes(value),value);
  for(const value of ['--accent:#08702d','--limebg:#d5fbd4'])assert.ok(light.split(';').includes(value),value);
  const flagship=await read('transactions/flagship.css');
  assert.match(dark,/--on-green:\s*#04090c\b/i);
  assert.doesNotMatch(flagship,/--(?:bg|accent|limebg|on-green)\s*:/i);
});

test('No mint overrides or hard-coded green effects in transaction styles',async()=>{
  assert.ok(sheets.includes('transactions/flagship.css'));
  const retired=/#(?:54ff79|46fc83|47ff85|57ff82|48ff6e|55fa87|44ff62|8cffa0|53ff79|aaffbb|307047|1b3028|0a1414|132b23|050809|102b1b)(?:[a-f\d]{2})?\b/i;
  for(const path of sheets){
    const css=await read(path);
    assert.doesNotMatch(css,retired,path);
    assert.equal(css.match(/--green\s*:/g)?.length??0,path==='style.css'?1:0,path);
    if(!path.startsWith('transactions/'))continue;
    for(const [literal,hex] of css.matchAll(/#([a-f\d]{3,8})\b/ig)){
      const rgb=hex.length<=4?hex.replace(/./g,'$&$&'):hex;
      const [r,g,b]=rgb.slice(0,6).match(/../g).map(channel=>parseInt(channel,16));
      assert.ok(g<=Math.max(r,b),path+' '+literal+' should derive from var(--green)');
    }
  }
});
