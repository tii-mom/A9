// Run from any cwd. Never give the Docker daemon the working tree as a build context.
import { registerHooks } from 'node:module';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
const prod = process.argv.includes('--production');
const image = prod ? 'a9-v175-prod-runner:local' : 'a9-v175-testnet-staging-runner:local';
const context = process.argv.includes('--prepare') ? join(import.meta.dirname, prod ? '.context-production' : '.context') : await mkdtemp(join(tmpdir(), 'a9-runner-'));
const archive = join(context, 'acton.tar.gz');
const digest = 'c2e640eacbb5b6ece1c343cab2ab6d2db74643d0706777aad181ed7e6e1bfc16';
const cmd = (name, args) => execFileSync(name, args, { stdio: 'inherit' });
try {
  if (process.argv.includes('--prepare')) await mkdir(context); // never reuse a dirty directory
  const paths = new Set();
  const hook = registerHooks({ resolve(specifier, parent, next) {
    const result = next(specifier, parent);
    if (!result.url.startsWith('node:')) {
      const file = relative(root, fileURLToPath(result.url));
      if (!/^backend\/src\/[\w/-]+\.mjs$/.test(file)) throw Error('Unreviewed Runner dependency');
      paths.add(file);
    }
    return result;
  }});
  await import('../../backend/src/payout-daemon.mjs');
  hook.deregister();
  for (const name of ['entrypoint','runtime',prod ? 'production' : 'staging']) paths.add('runner/containers/'+name+'.mjs');
  const protocol = 'contracts/v17.5/';
  for (const f of ['Acton.toml','scripts/presale-transfer.tolk','scripts/presale-refund.tolk',
    'contracts/types.tolk','contracts/jetton/storage.tolk','.acton/.version']) paths.add(protocol+f);
  for (const name of await readdir(join(root, protocol,'.acton'), {recursive:true})) {
    if (/^[\w/-]+\.tolk$/.test(name)) paths.add(protocol+'.acton/'+name);
  }
  for (const path of paths) {
    const src = resolve(root,path);
    if (await realpath(src) !== src) throw Error('Symlinks are not allowed in the image');
    const dest = join(context,'app',path);
    await mkdir(dirname(dest), {recursive:true});
    await copyFile(src,dest);
  }
  await copyFile(join(import.meta.dirname,'Dockerfile'), join(context,'Dockerfile'));
  if (process.env.ACTON_ARCHIVE) await copyFile(process.env.ACTON_ARCHIVE, archive);
  else cmd('curl',['--disable','-fsSL','--proto','=https','--retry','2','-o',archive,
    'https://github.com/ton-blockchain/acton/releases/download/v1.1.0/acton-x86_64-unknown-linux-gnu.tar.gz']);
  if (createHash('sha256').update(await readFile(archive)).digest('hex') !== digest) throw Error('Acton checksum mismatch');
  console.log('Allowlisted files:',paths.size,'Acton SHA-256 verified');
  if (!process.argv.includes('--prepare')) cmd('docker',['buildx','build','--platform','linux/amd64','--load','-t',image,context]);
} finally {
  if (!process.argv.includes('--prepare')) await rm(context,{recursive:true,force:true});
}
