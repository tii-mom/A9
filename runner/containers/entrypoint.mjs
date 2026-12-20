import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRunnerD1Client } from '../../backend/src/d1-http-client.mjs';
import { createPayoutDaemon } from '../../backend/src/payout-daemon.mjs';
import { checkActonSigner, createActonGramRefundBroadcaster, createActonPromoBroadcaster } from '../../backend/src/acton-broadcaster.mjs';
import { sameAddress, addressKey, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { leadership, supervise } from './runtime.mjs';
// The build allowlist includes exactly one profile. A cross-environment image cannot start.
const network = process.env.A9_NETWORK || 'testnet';
const prod = network === 'mainnet';

const stop = new AbortController();
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => stop.abort());
let last;
const report = status => {
  if (last !== status) console.log(JSON.stringify({service:'runner',status}));
  last = status;
};

async function main() {
  const mode = process.env.RUNNER_MODE || 'probe';
  if (Object.keys(process.env).some(k=>/^(?:CLOUDFLARE_(API_|ACCOUNT_|D1_|OAUTH)|CF_API_|WRANGLER_|A9_SQLITE_PATH|A9_ADMIN_|A9_BOT_)/.test(k))
      || !['mainnet','testnet'].includes(network)
      || (prod && Object.keys(process.env).some(k => k.includes('TESTNET')))) throw Error('ENV_REJECTED');
  const profile = prod ? (await import('./production.mjs')).PRODUCTION : (await import('./staging.mjs')).STAGING;
  if (profile.A9_NETWORK !== network) throw Error('PROFILE_MISMATCH');
  if (mode === 'probe') {
    if (process.env.A9_ACTON_WALLET || process.env.TONCENTER_API_KEY) throw Error('PROBE_REQUIRES_NO_SECRETS');
    const v = execFileSync('acton', ['--version'], {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:5000});
    if (!/^acton 1\.1\.0\s/.test(v)) throw Error('ACTON_UNAVAILABLE');
    if (process.platform !== 'linux' || process.arch !== 'x64' || !/^v24\.\d+\.\d+$/.test(process.version))
      throw Error('UNEXPECTED_RUNTIME');
    const tmp = await mkdtemp('/dev/shm/a9-probe-');
    await rm(tmp, {recursive:true});
    const db = createRunnerD1Client(globalThis.fetch,network);
    do {
      const [schema, write] = await db.batch([
        db.prepare('PRAGMA table_info(presale_orders)'),
        db.prepare('UPDATE runner_leases SET lease_until = lease_until WHERE 0'),
      ]);
      if (!schema.results.some(col => col.name === 'status') || write.meta.changes !== 0) throw Error('PROBE_FAILED');
      const row = await db.prepare('SELECT COUNT(*) AS n FROM runner_heartbeats WHERE network = ?').bind(network).first();
      if (!Number.isSafeInteger(row?.n)) throw Error('PROBE_FAILED');
      console.log(JSON.stringify({service:'runner',status:'probe-ok',os:process.platform,arch:process.arch,
        node:process.version,acton:'1.1.0',schema:true,writeChanges:write.meta.changes}));
      if (process.argv.includes('--once')) return;
      await sleep(60000,undefined,{signal:stop.signal}).catch(e => { if (!stop.signal.aborted) throw e; });
    } while (!stop.signal.aborted);
    return;
  }
  if (mode !== 'live' || process.env.RUNNER_CONFIRM !== profile.A9_RUNNER_ID
      || (prod && process.env.OPS_CONFIRM_MAINNET !== 'YES')
      || !process.env.A9_ACTON_WALLET || !process.env.TONCENTER_API_KEY) throw Error('EXECUTION_DISABLED');

  const db = createRunnerD1Client(globalThis.fetch,network);
  for (const wallet of [profile.A9_PRESALE_HOT_WALLET_ADDRESS,profile.A9_PRESALE_SALE_WALLET_ADDRESS]) {
    const cursor = await db.prepare('SELECT last_lt, last_hash, updated_at FROM chain_scan_cursors WHERE wallet_address = ? LIMIT 1')
      .bind(addressKey(wallet)).first();
    if (!/^[1-9]\d*$/.test(cursor?.last_lt) || !cursor?.last_hash || !cursor.updated_at) throw Error('MISSING_CURSOR');
  }
  process.umask(0o077);
  const home = await mkdtemp('/dev/shm/a9-');
  try {
    const walletDir = join(home,'.config','acton','wallets');
    await mkdir(walletDir,{recursive:true,mode:0o700});
    const path = join(walletDir,'global.wallets.toml');
    await writeFile(path,process.env.A9_ACTON_WALLET,{flag:'wx',mode:0o600});
    const env = { ...profile, ...(prod && {OPS_CONFIRM_MAINNET:process.env.OPS_CONFIRM_MAINNET,
      A9_PRESALE_SCAN_START_UTIME:process.env.A9_PRESALE_SCAN_START_UTIME}), PATH:'/usr/local/bin:/usr/bin:/bin', HOME:home, ACTON_WALLETS_FILE:path,
      ACTON_LOG_DIR:home, OPS_EXECUTE:'1', OPS_CONFIRM:'YES', TONCENTER_API_KEY:process.env.TONCENTER_API_KEY,
      ...(process.env.SSL_CERT_FILE ? {SSL_CERT_FILE:process.env.SSL_CERT_FILE} : {}) };
    delete process.env.A9_ACTON_WALLET;
    delete process.env.TONCENTER_API_KEY;
    // Reject a global wallet bundle even if it contains the expected signer.
    const { wallets } = JSON.parse(execFileSync('acton',['wallet','list','--json'],{
      env:{HOME:home,PATH:env.PATH,ACTON_WALLETS_FILE:path},cwd:'/app/contracts/v17.5',
      encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:5000,killSignal:'SIGKILL',
    }));
    if (!Array.isArray(wallets) || wallets.length !== 1 || wallets[0].name !== env.A9_PRESALE_HOT_WALLET_NAME
        || (prod && parseTonAddress(wallets[0].address)?.testOnly)
        || !sameAddress(wallets[0].address,env.A9_PRESALE_HOT_WALLET_ADDRESS)) throw Error('SIGNER_SCOPE_REJECTED');
    const signer = { network, baseEnv:env, projectRoot:'/app/contracts/v17.5',
      hotWalletName:env.A9_PRESALE_HOT_WALLET_NAME, expectedHotWalletAddress:env.A9_PRESALE_HOT_WALLET_ADDRESS };
    const leader = leadership(db, {runnerId:profile.A9_RUNNER_ID});
    const daemon = createPayoutDaemon({db, env, executeFlag:true, logger:{},
      presaleA9Broadcaster:leader.guard(createActonPromoBroadcaster({...signer,jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS})),
      presaleRefundBroadcaster:leader.guard(createActonGramRefundBroadcaster(signer)),
      signerCheck:() => checkActonSigner(signer),
    });
    await supervise({daemon,leader,signal:stop.signal,report});
  } finally { await rm(home,{recursive:true,force:true}); }
}
main().catch(() => { report('startup-or-runtime-failed'); process.exitCode = 1; });
