// The external wallet owns signing AND delivery. This module can only read the
// chain, record an attempt before handing off, and verify its complete receipt.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { normalizeTonAddress, parseTonAddress } from '../../backend/src/ton-address.mjs';
import { DEFAULT_PLAN, loadVerifiedMainnetPlan, evaluatePreconditions, evaluatePostconditions,
  validateSenderTransaction, validateTargetTransaction, followDownstreamChain, readFacts } from '../v175-mainnet-exec.mjs';
import { acquireStepLock, guardPath, atomicWriteJson } from './v175-exec-safe.mjs';

const { Cell, beginCell, loadMessage } = createRequire(new URL('../../.github/ci-tools/package.json', import.meta.url))('@ton/ton');
export const PLAN_HASH = 'ace0e0fe0b8a1409980cd9d6c5dc3c6d3330f9f45267fb86202288bb9de08eb4';
const FILE_HASH = 'f8005a55a883ef5eee939ff5a26ecb92ed813e5ccc27b9f2532a78eaadd0823f';
const schema = 'a9-tonconnect-attempt/1';
const hex = /^[0-9a-f]{64}$/;
const digest = data => createHash('sha256').update(data).digest('hex');
const b64 = hash => Buffer.from(hash, 'hex').toString('base64');
const allOK = checks => checks.length > 0 && checks.every(c => c.ok);
const requireOk = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }); };

function freeze(obj) {
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) freeze(v);
    Object.freeze(obj);
  }
  return obj;
}

export async function frozenPlan(path = DEFAULT_PLAN) {
  requireOk(digest(await readFile(path)) === FILE_HASH, 'FILE_MISMATCH');
  const plan = await loadVerifiedMainnetPlan(path);
  requireOk(plan.planHash === PLAN_HASH && plan.network === 'mainnet'
    && plan.parameters.execution.globalId === -239 && plan.steps.length === 5, 'PLAN_MISMATCH');
  for (const s of plan.steps) {
    const deploy = [1, 4].includes(s.step);
    requireOk(s.from === plan.roles[deploy ? 'deployer' : 'treasury']
      && Boolean(s.stateInit) === deploy && s.bounce === !deploy, 'ROLE_MISMATCH');
    for (const field of [s.body, s.stateInit].filter(Boolean)) {
      const cells = Cell.fromBoc(Buffer.from(field.boc64, 'base64'));
      requireOk(cells.length === 1 && cells[0].hash().toString('hex') === field.cellHash, 'CELL_MISMATCH');
    }
    if (deploy) requireOk(s.to.raw === '0:' + s.stateInit.cellHash, 'INIT_MISMATCH');
  }
  return freeze(plan);
}

export function requestFor(plan, step, account, validUntil) {
  const s = plan.steps[step - 1];
  requireOk(plan.planHash === PLAN_HASH && s && s.step === step, 'STEP_MISMATCH');
  requireOk(account?.chain === '-239', 'WRONG_NETWORK');
  requireOk(typeof account.address === 'string' && /^0:[a-fA-F0-9]{64}$/.test(account.address)
    && normalizeTonAddress(account.address) === s.from, 'WRONG_SENDER');
  const address = s.bounce ? s.to.friendly : s.to.nonBounceable;
  const parsed = parseTonAddress(address);
  requireOk(parsed?.workchain === 0 && parsed.testOnly === false && parsed.bounceable === s.bounce
    && normalizeTonAddress(address) === s.to.raw, 'DESTINATION_MISMATCH');
  const msg = { address, amount: s.attachNano, payload: s.body.boc64 };
  if (s.stateInit) msg.stateInit = s.stateInit.boc64;
  return { from: s.from, network: '-239', validUntil, messages: [msg] };
}

export function publicPlan(plan) {
  return { planHash: PLAN_HASH, planFileSha256: FILE_HASH, network: plan.network,
    protocolVersion: plan.protocolVersion, steps: plan.steps.map(s => ({
      step: s.step, senderRole: s.senderRole, gateNano: s.gateNano, id: s.id, body: s.body.name,
      title: ['部署 JettonMaster', '铸造 100 亿 A9', '永久放弃铸币权', '部署 RoundController', '注资 82 亿 A9'][s.step - 1],
      from: s.from, message: requestFor(plan, s.step, { address: s.from, chain: '-239' }, 0).messages[0],
    })) };
}

// Wallet-returned bytes never go to disk or logs. Track both the exact BoC
// root and TEP-467 normalized hash (some indexers normalize external messages).
export function externalHashes(boc, sender) {
  requireOk(typeof boc === 'string' && boc.length < 131072 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(boc), 'BAD_BOC');
  const cells = Cell.fromBoc(Buffer.from(boc, 'base64'));
  requireOk(cells.length === 1, 'BAD_BOC');
  const { info, body } = loadMessage(cells[0].beginParse());
  requireOk(info.type === 'external-in' && info.dest.toRawString() === sender, 'EXTERNAL_SENDER_MISMATCH');
  const normalized = beginCell().storeUint(2, 2).storeUint(0, 2).storeAddress(info.dest)
    .storeCoins(0).storeBit(false).storeBit(true).storeRef(body).endCell();
  return { exact: cells[0].hash().toString('hex'), normalized: normalized.hash().toString('hex') };
}

async function verifyOnChain(plan, s, attempt, chain, facts) {
  const history = async account => {
    const rows = await chain.transactionsV3({ account, limit: 100, offset: 0 });
    requireOk(Array.isArray(rows), 'BAD_HISTORY');
    return rows.filter(tx => normalizeTonAddress(tx.account) === account);
  };
  const single = rows => {
    requireOk(rows.length <= 1, 'AMBIGUOUS_RECEIPT');
    return rows[0];
  };
  const sender = single((await history(s.from)).filter(tx =>
    tx.in_msg?.hash === b64(attempt.exact) || tx.in_msg?.hash_norm === b64(attempt.normalized)));
  if (!sender) return null;
  const src = validateSenderTransaction(sender, s);
  requireOk(src.ok && hex.test(src.txHashHex) && !sender.in_msg.source
    && Number(sender.now) >= attempt.start - 30 && Number(sender.now) <= attempt.until + 30
    && typeof sender.out_msgs[0].bounce === 'boolean' && src.outMessageHashB64, 'SENDER_RECEIPT_INVALID');
  const dest = single((await history(s.to.raw)).filter(tx => tx.in_msg?.hash === src.outMessageHashB64));
  if (!dest) return null;
  const target = validateTargetTransaction(dest, s);
  requireOk(target.ok && hex.test(target.txHashHex) && dest.in_msg.message_content?.hash === b64(s.body.cellHash)
    && dest.in_msg.bounce === s.bounce && String(dest.in_msg.value) === s.attachNano, 'TARGET_RECEIPT_INVALID');
  const downstream = await followDownstreamChain({ chain, plan, step: s, targetRawTx: dest, targetSummary: target });
  if (['pending', 'unknown'].includes(downstream.status)) return null;
  requireOk(downstream.status === 'ok' && downstream.links.every(hop =>
    hex.test(hop.txHashHex) && hop.outMsgHash && hop.inMsg.hash === hop.outMsgHash), 'DOWNSTREAM_INVALID');
  const after = await facts(chain, plan);
  if (!allOK(evaluatePostconditions(plan, s, after))) return null;
  requireOk(after.senders[s.senderRole].seqno === attempt.seqno + 1
    && after.master.codeCellHash?.toLowerCase() === plan.code.JettonMaster.codeHash.toLowerCase(), 'POST_STATE_CONFLICT');
  return [src.txHashHex, target.txHashHex, ...downstream.links.map(h => h.txHashHex)];
}

export function deploymentDesk({ plan, chain, guardDir, facts = readFacts, now = Date.now }) {
  requireOk(Object.isFrozen(plan) && plan.planHash === PLAN_HASH, 'PLAN_MISMATCH');
  const file = n => guardPath(guardDir, PLAN_HASH, n);
  async function read(n) {
    let row;
    try { row = JSON.parse(await readFile(file(n), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    requireOk(row?.schema === schema && row.planHash === PLAN_HASH && row.step === n
      && Number.isSafeInteger(row.seqno) && row.seqno >= 0 && row.until === row.start + 300
      && ['wallet-pending', 'receipt-pending', 'verified'].includes(row.state), 'GUARD_CONFLICT');
    if (row.state !== 'wallet-pending') requireOk(hex.test(row.exact) && hex.test(row.normalized), 'GUARD_CONFLICT');
    if (row.state === 'verified') requireOk(Array.isArray(row.txs)
      && row.txs.length === [2, 3, 2, 2, 4][n - 1] && row.txs.every(h => hex.test(h)), 'GUARD_CONFLICT');
    return row;
  }
  async function status() {
    const rows = [];
    let next = 1;
    for (let n = 1; n <= 5; n++) {
      const row = await read(n);
      requireOk(!row || n === next, 'GUARD_GAP');
      if (row?.state === 'verified') next++;
      rows.push({ step: n, state: row?.state || 'idle', txs: row?.txs || [] });
    }
    return { next, rows };
  }
  async function locked(n, fn) {
    requireOk(Number.isInteger(n) && n >= 1 && n <= 5, 'STEP_MISMATCH');
    const lock = await acquireStepLock({ guardDir, planHash: PLAN_HASH, step: n, command: 'tonconnect' });
    try { return await fn(plan.steps[n - 1], await read(n)); }
    finally { await lock.release(); }
  }
  return {
    status,
    prepare: ({ step, account, planHash }) => locked(step, async (s, existing) => {
      requireOk(planHash === PLAN_HASH, 'PLAN_MISMATCH');
      requireOk(!existing && (await status()).next === step, 'STEP_LOCKED');
      requestFor(plan, step, account, 0);
      const before = await facts(chain, plan);
      requireOk(allOK(evaluatePreconditions(plan, s, before)) &&
        (step === 1 || allOK(evaluatePostconditions(plan, plan.steps[step - 2], before))), 'PRECONDITION_FAILED');
      const sender = before.senders[s.senderRole];
      requireOk(sender.address === s.from && Number.isSafeInteger(sender.seqno) && sender.seqno >= 0, 'SENDER_UNAVAILABLE');
      const { nowSec: start } = await chain.chainTime();
      requireOk(Number.isSafeInteger(start) && Math.abs(now() / 1000 - start) <= 60, 'CLOCK_MISMATCH');
      const until = start + 300;
      const request = requestFor(plan, step, account, until);
      await atomicWriteJson(file(step), { schema, step, planHash, seqno: sender.seqno, start, until, state: 'wallet-pending' });
      return request;
    }),
    accept: ({ step, boc }) => locked(step, async (s, row) => {
      requireOk(row?.state === 'wallet-pending', 'STEP_LOCKED');
      const hashes = externalHashes(boc, s.from);
      for (let n = 1; n < step; n++) {
        const prior = await read(n);
        requireOk(prior?.state === 'verified' && prior.normalized !== hashes.normalized, 'REPLAY');
      }
      await atomicWriteJson(file(step), { ...row, ...hashes, state: 'receipt-pending' });
    }),
    check: step => locked(step, async (s, row) => {
      if (row?.state === 'verified') return row.txs;
      requireOk(row?.state === 'receipt-pending', 'NO_WALLET_RECEIPT');
      const txs = await verifyOnChain(plan, s, row, chain, facts);
      if (txs) await atomicWriteJson(file(step), { ...row, state: 'verified', txs });
      return txs;
    }),
  };
}
