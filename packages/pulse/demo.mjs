import {installImages, installHead, manifest} from './pwa.mjs';
// Local, static previews only. Omit the API proxy, release scripts and source tree.
import {cp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {greenpaper, readerView, compactStyle, policies, shellStyles} from './release.mjs';
import {buildDemo} from './build.mjs';
import {withReadingLinks} from './reader.mjs';
import {boxFilmAssets} from './box-film-assets.mjs';
import {demoDocument} from './demo-docs.mjs';

const [, , surface, target] = process.argv;
if (process.argv.length !== 4 || !['mini','web'].includes(surface) || !target?.trim()) {
  throw Error('Usage: node packages/pulse/demo.mjs mini|web <new directory>');
}
const root = fileURLToPath(new URL('.', import.meta.url));
const out = resolve(target);
await mkdir(out);
// Export exactly this build. Never copy stale chunks from another local build.
const {outputFiles}=await buildDemo();
const digest=createHash('sha256');
for(const file of outputFiles)digest.update(file.path.slice(root.length)).update('\0').update(file.contents);
for(const name of ['style.css','market.css']) {
  const base = await readFile(join(root,name));
  const css = name==='style.css' ? await shellStyles(base) : base;
  const mini = surface==='mini' && name==='style.css' ?
    await readFile(join(root,'quest-mini.css'),'utf8') + (await Promise.all(['mini-details.css','mini-pages.css','mini-wide.css'].map(file=>readFile(join(root,file),'utf8')))).join('') : '';
  const content=await compactStyle(css+mini);
  digest.update(name).update('\0').update(content);
  await writeFile(join(out,name),content);
}
// A reload must never mix a cached module with a new lazy import. Relative
// imports, preloads and chart retries resolve within the same mini bundle.
const version=surface==='mini'?digest.digest('hex').slice(0,16):'';
const bundle=version?'bundle/'+version:'bundle';
await mkdir(join(out,bundle),{recursive:true});
for(const file of outputFiles){
  const rel=file.path.slice(root.length);
  if(!rel.startsWith('bundle/'))throw Error('Unexpected demo output');
  await writeFile(join(out,bundle,rel.slice('bundle/'.length)),file.contents);
}
await mkdir(join(out,'box-film'));
await mkdir(join(out,'realm-clips'));
for (const asset of boxFilmAssets) await cp(join(root,asset),join(out,asset));
await mkdir(join(out,'pwa'));
for (const name of installImages) await cp(join(root,name),join(out,name));
await writeFile(join(out,'a9.webmanifest'),manifest('demo'));
for(const name of ['mark.svg','favicon.ico','avatar.svg','avatars','foil','fonts','chests']) {
  await cp(join(root,name),join(out,name),{recursive:true});
}
let shell = await readFile(join(root,'index.html'),'utf8');
if(version) shell=shell.replaceAll('./bundle/','./'+bundle+'/')
  .replace('style.css?v=9','style.css?v='+version)
  .replace('<html ','<html data-assets="'+version+'" ');
if(!shell.includes("connect-src 'none'")) throw Error('Review demo connection policy');
const book = withReadingLinks(demoDocument('greenpaper',await greenpaper())).replaceAll('href="/"','href="/?theme=dark"');
for(const chapter of ['greenpaper','redpaper','rules','greenpaper/en','greenpaper/light','greenpaper/en-light']) {
  await mkdir(join(out,chapter));
  await writeFile(join(out,chapter,'index.html'),readerView(book,chapter.split('/')[1]||''));
}
for(const [name,html] of await policies()){
  const page=demoDocument(name,html).replaceAll('href="/"','href="/?theme=dark"');
  await writeFile(join(out,name),page);
  for(const variant of ['','en','light','en-light']){
    const dir=join(out,name.slice(0,-5),variant);
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'index.html'),readerView(page,variant));
  }
}
await writeFile(join(out,'index.html'),shell.replace('</head>',installHead('demo')+'\n</head>').replace('<html ',`<html data-surface="${surface}" `));
