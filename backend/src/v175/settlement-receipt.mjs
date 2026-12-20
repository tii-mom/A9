// Read-only v17.5 verification. The transaction belongs to the controller, not the submitting wallet.
import { normalizeTonAddress as address } from '../ton-address.mjs';
import { parseBoc } from '../ton-cell.mjs';
import { decodeRoundControllerEventBoc } from '../v17-finality-verifier.mjs';
import { decodeMessage } from './codec.mjs';
import { EVENTS, ROUND_STATUS } from './constants.mjs';
import { normalizeHexHash, queryIdFromEvidenceHash, sha256Canonical } from '../../../operations/lib/market-oracle.mjs';

function matchesRound(evidence, rd) {
  const { round, observation } = evidence;
  return rd.status === (observation.passed ? ROUND_STATUS.SUCCEEDED : ROUND_STATUS.FAILED)
    && rd.qualifiedCandles === observation.qualifiedCandles && rd.candleHash === observation.candleHash
    && rd.pendingDeposits === 0 && rd.settledAt >= observation.windowEndSec
    && ['targetPriceUsdE8','stakeOpenAt','stakeCloseAt','totalStakeRaw','earlyStakeRaw','stakeCount']
      .every(k => rd[k] === round[k]);
}

function eventOf(tx, controller) {
  const events = [];
  for (const msg of tx.out_msgs) {
    if (msg.destination != null) continue;
    const body = msg.message_content?.body;
    if (!body) continue;
    const cells = parseBoc(body);
    const cell = cells[0];
    if (cells.length !== 1 || cell.bits < 32 || Number(cell.readBits(0,32)) !== EVENTS.ROUND_SETTLED) continue;
    if (address(msg.source) !== controller || cell.bits !== 976 || cell.exotic || cell.refs.length) return null;
    events.push(decodeRoundControllerEventBoc(body));
  }
  return events.length === 1 ? events[0] : null;
}

// Fail closed on unindexed, ambiguous, bounced or partial results. A later Cron can retry the read.
export async function findSettlementReceipt({ tc, evidence, round, nowSec }) {
  const { network, controller, roundId, signers } = evidence;
  if (!matchesRound(evidence, round) || round.settledAt > nowSec || tc.testnet !== (network === 'testnet')) return null;
  const head = await tc._verifiedPaymentHead();
  if (!Number.isSafeInteger(head) || head < 1) return null;
  const params = new URLSearchParams({ account: controller, start_utime: round.settledAt,
    end_utime: round.settledAt + 1, limit: 100, sort: 'asc' });
  const page = await tc._requestV3('/transactions?' + params);
  if (!Array.isArray(page?.transactions) || page.transactions.length >= 100 || page.error
      || page.errors?.length || page.ok === false || page.success === false || Number(page.code) >= 400) return null;
  const matches = [];
  const queryId = queryIdFromEvidenceHash(sha256Canonical(evidence));
  for (const tx of page.transactions) {
    if (address(tx.account) !== controller) return null;
    if (tx.now !== round.settledAt) continue;
    const msg = tx.in_msg;
    const phase = tx.description;
    const hash = normalizeHexHash(tx.hash);
    if (!hash || /^0+$/.test(hash) || tx.trace_incomplete || tx.aborted === true || phase?.aborted !== false
        || phase.compute_ph?.success !== true || phase.compute_ph.exit_code !== 0
        || phase.action?.success !== true || phase.action.result_code !== 0
        || !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno < 1 || tx.mc_block_seqno > head
        || !Array.isArray(tx.out_msgs) || msg?.bounced !== false || !signers.includes(address(msg.source))
        || address(msg.destination) !== controller || !/^[1-9]\d*$/.test(msg.value) || BigInt(msg.value) < 350000000n) continue;
    let fields, event;
    try {
      fields = decodeMessage(msg.message_content.body, {expectedName:'SettleRound'}).fields;
      event = eventOf(tx, controller);
    } catch { continue; }
    if (String(fields.queryId) !== queryId || Number(fields.roundId) !== roundId
        || Number(fields.qualifiedCandles) !== round.qualifiedCandles || fields.candleHash !== BigInt(round.candleHash)
        || event?.type !== 'EvRoundSettled' || event.roundId !== roundId
        || !['status','qualifiedCandles','candleHash','totalStakeRaw','rewardBudgetRaw'].every(k => event[k] === round[k])) continue;
    matches.push({ hash, queryId, event, sender:address(msg.source), settledAt:tx.now, mcBlock:tx.mc_block_seqno, head });
  }
  return matches.length === 1 ? matches[0] : null;
}

export async function verifiedSettlementTxHash(db, env, item) {
  if (env.A9_ROUND_ORACLE_ENABLED !== '1' || !db || item?.protocolVersion !== 'v17.5'
      || ![2,3].includes(item.round?.status)) return null;
  try {
    const controller = address(env.A9_ROUND_CONTROLLER_ADDRESS);
    if (!controller || controller !== address(item.controller)) return null;
    const row = await db.prepare(`SELECT * FROM v175_round_settlement_evidence
      WHERE network=? AND round_controller=? AND round_id=? AND status='VERIFIED'`)
      .bind(env.A9_NETWORK, controller, item.roundId).first();
    if (!row) return null;
    const e = JSON.parse(row.evidence_json);
    const r = JSON.parse(row.receipt_json);
    if (sha256Canonical(e) !== row.evidence_digest || e.network !== env.A9_NETWORK
        || e.controller !== controller || e.roundId !== item.roundId || !matchesRound(e,item.round)
        || r.settledAt !== item.round.settledAt || r.event.roundId !== item.roundId
        || r.queryId !== queryIdFromEvidenceHash(row.evidence_digest) || !e.signers.includes(r.sender)
        || r.event.rewardBudgetRaw !== item.round.rewardBudgetRaw || r.event.status !== item.round.status
        || r.event.candleHash !== item.round.candleHash || r.event.qualifiedCandles !== item.round.qualifiedCandles
        || row.candle_hash !== item.round.candleHash || row.qualified_candles !== item.round.qualifiedCandles
        || r.hash !== row.settlement_tx_hash || !/^[a-f0-9]{64}$/.test(r.hash)) return null;
    return '0x' + r.hash;
  } catch { return null; }
}
