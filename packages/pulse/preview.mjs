// Single command for both read-only surfaces. Files live in memory after startup.
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {release} from './release.mjs';
import {startPreview} from './serve.mjs';

if (process.argv.length !== 2) throw new Error('Usage: node packages/pulse/preview.mjs');
const temp = await mkdtemp(join(tmpdir(),'a9-pulse-preview-'));
const servers = [];
try {
  for (const [surface,port] of [['mini',4390],['web',4391]]) {
    const dir = join(temp,surface);
    await release({out:dir,network:'testnet',surface});
    servers.push(await startPreview({dir,port}));
  }
  console.log('Pulse v9 · testnet · read only\nMini http://127.0.0.1:4390/#/round\nWeb  http://127.0.0.1:4391/#/round');
} catch (err) {
  for (const server of servers) server.close();
  throw err;
} finally {
  await rm(temp,{recursive:true,force:true});
}
