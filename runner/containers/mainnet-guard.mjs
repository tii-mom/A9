import { PRODUCTION as config, DATABASE_ID } from './production.mjs';
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { matchesTonChainIdentity } from '../../backend/src/toncenter.mjs';
import { checkStandaloneD1 } from '../../backend/src/v175/database.mjs';

const accounts = [config.A9_PRESALE_HOT_WALLET_ADDRESS,config.A9_TEAM_WALLET_ADDRESS].map(normalizeTonAddress);
const validHash = value => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-zA-Z0-9+/]{43}=)$/i.test(value)
  && !/^(?:0{64}|A{43}=)$/.test(value);
const ltOk = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) < 2n**64n;

export function mainnetOutbound(request,mode,send=fetch) {
  const url = new URL(request.url);
  if (mode !== 'live' || url.origin !== 'https://toncenter.com' || !['GET','POST'].includes(request.method)
      || !/^\/api\/v[23]\//.test(url.pathname) || /%(?:2f|5c|2e|25)/i.test(url.pathname))
    return new Response(null,{status:403});
  return send(request,{redirect:'error'});
}

export async function verifyLedger(env) {
  if (env.LEDGER_ID !== DATABASE_ID || env.A9_NETWORK !== 'mainnet' || env.TONCENTER_TESTNET_API_KEY
      || env.TONCENTER_API_BASE || env.TONCENTER_V3_API_BASE || !env.DB) throw Error('MAINNET_BINDING_INVALID');
  if ((await checkStandaloneD1(env.DB,{businessNetwork:env.A9_BUSINESS_VERSION==='S53-v1'?'mainnet':null})).length) throw Error('MAINNET_MIGRATIONS_REQUIRED');
  const other = await env.DB.prepare("SELECT 1 AS n FROM runner_heartbeats WHERE network!='mainnet' OR runner_id!=? LIMIT 1")
    .bind(config.A9_RUNNER_ID).first();
  if (other) throw Error('FOREIGN_RUNNER');
}

async function get(env,url,send) {
  if (!env.TONCENTER_API_KEY) throw Error('RPC_CONFIGURATION_REQUIRED');
  const response = await send(url,{method:'GET',headers:{'X-API-Key':env.TONCENTER_API_KEY},
    redirect:'error',signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw Error('MAINNET_RPC_UNAVAILABLE');
  const body = await response.json();
  if (body?.error || body?.ok === false || body?.success === false) throw Error('MAINNET_RPC_INVALID');
  return body;
}

export async function checkNetwork(env,send=fetch) {
  const body = await get(env,config.TONCENTER_API_BASE+'/getMasterchainInfo',send);
  const indexed = await get(env,config.TONCENTER_V3_API_BASE+'/masterchainInfo',send);
  if (!matchesTonChainIdentity(body,indexed,'-239')) throw Error('WRONG_CHAIN');
}

export function scanEpoch(env,now=Math.floor(Date.now()/1000)) {
  const epoch = Number(env.A9_PRESALE_SCAN_START_UTIME);
  if (!/^[1-9]\d{9}$/.test(env.A9_PRESALE_SCAN_START_UTIME) || epoch > now || epoch === 1797727755)
    throw Error('REVIEWED_MAINNET_EPOCH_REQUIRED');
  return epoch;
}

export async function requireCursors(db) {
  const {results} = await db.prepare('SELECT wallet_address,last_lt,last_hash,updated_at FROM chain_scan_cursors').all();
  if (!accounts.every(a=>results?.some(r=>r.wallet_address===a))
      || !results.every(r=>{
        const gap=accounts.some(a=>r.wallet_address==='v2-gap:'+a);
        return (accounts.includes(r.wallet_address) || gap) && r.updated_at > 0
          && (gap && r.last_lt==='0' ? /^[a-f0-9]{64}$/.test(r.last_hash) : ltOk(r.last_lt) && validHash(r.last_hash));
      })) throw Error('MISSING_OR_FOREIGN_CURSOR');
}

// Explicit one-shot, signer-free bootstrap on a pristine release DB. Never jump an existing cursor.
// Review the last finalized tx strictly BEFORE the approved start second for BOTH accounts.
// Live v3 then resumes by LT, so same-second payments at and after cutover are included.
export async function bootstrap(env,send=fetch,now=Math.floor(Date.now()/1000)) {
  if (env.RUNNER_MODE !== 'bootstrap' || env.BOOTSTRAP_CONFIRM !== config.A9_RUNNER_ID
      || env.OPS_CONFIRM_MAINNET === 'YES' || env.A9_ACTON_WALLET) throw Error('BOOTSTRAP_DISABLED');
  const epoch = scanEpoch(env,now);
  await verifyLedger(env);
  await checkNetwork(env,send);
  const values = [];
  for (const [i,wallet] of accounts.entries()) {
    const params = new URLSearchParams({account:wallet,end_utime:String(epoch-1),limit:'1',sort:'desc'});
    const {transactions} = await get(env,config.TONCENTER_V3_API_BASE+'/transactions?'+params,send);
    const tx = transactions?.[0];
    const pin = i === 0 ? env.HOT_ANCHOR : env.SALE_ANCHOR;
    if (!Array.isArray(transactions) || transactions.length !== 1 || !ltOk(tx?.lt) || !validHash(tx.hash)
        || pin !== tx.lt+':'+tx.hash || normalizeTonAddress(tx.account) !== wallet || parseTonAddress(tx.account)?.testOnly
        || !Number.isSafeInteger(tx.now) || tx.now <= 0 || tx.now >= epoch
        || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno <= 0) throw Error('UNVERIFIED_MAINNET_ANCHOR');
    values.push(wallet,tx.lt,tx.hash,now);
  }
  // Materialize the empty-ledger predicate once for both rows. A failure rolls back both.
  const r = await env.DB.prepare(`INSERT INTO chain_scan_cursors(wallet_address,last_lt,last_hash,updated_at)
    WITH initial AS MATERIALIZED (
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM chain_scan_cursors)
      AND NOT EXISTS (SELECT 1 FROM runner_heartbeats)
      AND NOT EXISTS (SELECT 1 FROM runner_leases WHERE lease_until >= ?)
      AND NOT EXISTS (SELECT 1 FROM presale_orders) AND NOT EXISTS (SELECT 1 FROM presale_payouts)
      AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs))
    SELECT ?,?,?,? FROM initial UNION ALL SELECT ?,?,?,? FROM initial`).bind(now,...values).run();
  if (!r.success || r.meta?.changes !== 2) throw Error('BOOTSTRAP_REQUIRES_EMPTY_LEDGER');
  await requireCursors(env.DB);
}
