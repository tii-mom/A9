// Mainnet card-only settlement. The route owns signature verification and
// authorization. Preview and execution independently derive the same plan.
import { addressKey, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { readMainnetReferrals } from './mainnet-referrals.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';
import { D1QuestCardEngine } from './d1-quest-card-store.mjs';
import {
  QUEST_CARD_TIERS, ROUND_AIRDROP_CARD_REWARDS, STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND,
  computeStakeReferralCards, normalizeTxHashKey,
} from './quest-card-engine.mjs';
import { V17RewardError, buildStakeReferralCreditId, pickDeterministicAirdropWinner } from './v17-rewards.mjs';
import {
  assertMainnetReader, buildVerifiedRoundFinalitySnapshot, canonicalStringify,
  mainnetReceipts, RC_STATUS_SUCCEEDED, sha256HexAsync, verifyRoundFinalitySnapshotIntegrity,
} from './v17-finality-verifier.mjs';

export const MAINNET_ROUND_CONTROLLER = 'EQDzru935Cka4LC7dmDF4BKXsljlyLGjjf7GlXubHEgv0zPO';
const channels = new Map([['stake-referral', 'STAKE_REFERRAL'], ['airdrop', 'ROUND_AIRDROP']]);
const assert = (condition, code = 'MAINNET_EVIDENCE_CONFLICT') => {
  if (!condition) throw new V17RewardError(code, 'Mainnet card settlement needs independently verified evidence');
};
const plainWallet = value => {
  const wallet = normalizeTonAddress(value);
  assert(wallet && !parseTonAddress(value)?.testOnly);
  return wallet;
};
const txKey = value => {
  assert(typeof value === 'string' && /^(?:(?:0x)?[0-9a-fA-F]{64}|[A-Za-z0-9+/_-]{43}=?)$/.test(value));
  const key = normalizeTxHashKey(value);
  assert(/^[0-9a-f]{64}$/.test(key) && !/^0+$/.test(key));
  return key;
};

// Use the same SELECT before review and inside the write transaction. This
// includes the exact consumed card set and the ticket receipt, which is a
// different transaction from the controller deposit.
const stakeRows = `SELECT json_group_array(row_json) AS fingerprint FROM (
  SELECT json_array(i.intent_id,i.wallet_key,i.wallet_address,i.total_face_raw,i.stake_tx_hash,
    i.status,i.card_verified,i.card_ids_json,i.card_count,i.signing_prepared_at,t.tx_hash,
    (SELECT json_group_array(json_array(c.card_id,c.tier,c.face_value_raw,c.owner_wallet_key,c.status,c.locked_round_id))
       FROM quest_cards c WHERE c.card_id IN (SELECT value FROM json_each(i.card_ids_json)))) AS row_json
  FROM quest_card_stake_intents i LEFT JOIN quest_card_used_tx_hashes t
    ON t.ref_id=i.intent_id AND t.purpose='STAKE_VERIFY'
  WHERE i.round_id=? AND i.status IN ('VERIFIED','PENDING','REVIEW') ORDER BY i.intent_id)`;

function reconcileChainStake(snapshot, receipts) {
  const stake = new Map();
  const ids = new Set([txKey(snapshot.settlementTxHash)]);
  const settledLt = BigInt(receipts.settlement.lt);
  for (const tx of [...receipts.deposits, ...receipts.exits]) {
    const id = txKey(tx.txHash);
    assert(!ids.has(id) && BigInt(tx.lt) > 0n && BigInt(tx.lt) < settledLt);
    ids.add(id);
    const amount = tx.type === 'EvDepositAccepted' ? BigInt(tx.amountRaw)
      : -(BigInt(tx.refundRaw) + BigInt(tx.burnedRaw));
    if (tx.type === 'EvEarlyExited') assert(BigInt(tx.refundRaw) === (-amount * 85n) / 100n);
    stake.set(tx.owner, (stake.get(tx.owner) ?? 0n) + amount);
  }
  for (const p of snapshot.participants) {
    assert(stake.get(p.walletKey) === BigInt(p.stakeRaw));
    stake.delete(p.walletKey);
  }
  for (const remainder of stake.values()) assert(remainder === 0n);
}

async function participantsFor(db, snapshot, receipts, forReferral) {
  const depositTimes = new Map();
  const { fingerprint } = await db.prepare(stakeRows).bind(snapshot.roundId).first();
  const participants = new Map(snapshot.participants.map(p => [p.walletKey, { ...p, intents: [] }]));
  // Keep all occurrences. A repeated query key for the same wallet must
  // still fail the exact-one-deposit check rather than overwrite a receipt.
  const depositsByIntent = new Map(), lastExit = new Map();
  for (const d of receipts.deposits) {
    if (d.initiator !== d.owner) continue;
    const lookup = d.owner + ':qsi_' + d.queryKey;
    if (!depositsByIntent.has(lookup)) depositsByIntent.set(lookup, []);
    depositsByIntent.get(lookup).push(d);
  }
  for (const {owner, lt} of receipts.exits) {
    const time = BigInt(lt);
    if (time > (lastExit.get(owner) ?? 0n)) lastExit.set(owner, time);
  }
  const seen = new Set();
  for (const entry of JSON.parse(fingerprint)) {
    const [id,key,address,amount,hash,status,verified,ids,count,preparedAt,usedHash,cardData] = JSON.parse(entry);
    const deposits = depositsByIntent.get(key + ':' + id) ?? [];
    if (status !== 'VERIFIED') {
      assert(!deposits.length, 'STAKE_RECONCILIATION_PENDING');
      continue;
    }
    assert(verified === 1 && preparedAt > 0 && /^qsi_[0-9a-f]{12}$/.test(id) && plainWallet(address) === key);
    assert(deposits.length === 1 && deposits[0].amountRaw === amount && txKey(hash) === txKey(usedHash));
    const selected = JSON.parse(ids);
    const cards = typeof cardData === 'string' ? JSON.parse(cardData) : cardData;
    assert(Array.isArray(selected) && selected.length === count && count >= 1 && count <= 3 && cards.length === count);
    let sum = 0n;
    for (const [cardId,tier,face,owner,state,round] of cards) {
      assert(selected.includes(cardId) && !seen.has(cardId) && state === 'CONSUMED' && owner === key && round === snapshot.roundId);
      assert(QUEST_CARD_TIERS[tier]?.faceValueRaw === face);
      seen.add(cardId);
      sum += BigInt(face);
    }
    assert(sum.toString() === amount);
    // An exited stake is not restored by a later, unrelated deposit.
    if ((lastExit.get(key) ?? 0n) > BigInt(deposits[0].lt)) continue;
    const participant = participants.get(key);
    assert(participant);
    if (forReferral) {
      const { timestamp } = deposits[0];
      assert(Number.isSafeInteger(timestamp) && timestamp > 0, 'INVALID_STAKE_EVIDENCE');
      depositTimes.set(id, timestamp);
    }
    participant.intents.push({ id, amount, ticketHash: txKey(hash), depositHash: txKey(deposits[0].txHash), cardIds: selected });
  }
  const all = [...participants.values()];
  for (const p of all) {
    const eligible = p.intents.reduce((sum, i) => sum + BigInt(i.amount), 0n);
    assert(eligible <= BigInt(p.stakeRaw));
    p.eligibleStakeRaw = eligible.toString();
  }
  return { participants: all, fingerprint, depositTimes };
}

async function derive({ db, questCardEngine, action, roundId, chainReader, nowSec, reviewBudgetMs }) {
  assert(channels.has(action) && Number.isSafeInteger(roundId) && roundId >= 1 && roundId <= 0xffffffff, 'BAD_REQUEST');
  assert(questCardEngine instanceof D1QuestCardEngine && questCardEngine.db === db && db?.batch, 'CROSS_DB_REWARD_FORBIDDEN');
  assertMainnetReader(chainReader);
  const snapshot = await buildVerifiedRoundFinalitySnapshot({
    network:'mainnet', roundController:MAINNET_ROUND_CONTROLLER, roundId, chainReader, reviewBudgetMs,
  });
  await verifyRoundFinalitySnapshotIntegrity(snapshot);
  const receipts = mainnetReceipts(snapshot);
  assert(snapshot.statusCode === RC_STATUS_SUCCEEDED && snapshot.participantCount > 0, 'ROUND_NOT_SUCCEEDED');
  assert(snapshot.settledAt <= nowSec && txKey(snapshot.settlementTxHash) && BigInt(snapshot.rewardBudgetRaw) > 0n);
  reconcileChainStake(snapshot, receipts);
  const forReferral = action === 'stake-referral';
  const {participants, fingerprint, depositTimes} = await participantsFor(db, snapshot, receipts, forReferral);
  const eligible = participants.filter(p => p.intents.length);
  assert(eligible.length, 'NO_PARTICIPANTS');
  const {winnerKey} = await pickDeterministicAirdropWinner(roundId, eligible.map(p => p.walletKey), snapshot.airdropSeedHash);
  // Binding after the last active receipt must not change a zero-award
  // approval or invalidate a replay. Earlier bindings remain guarded at commit.
  const bindings = forReferral ? await readMainnetReferrals(db, eligible.map(p => ({
    walletKey:p.walletKey,
    through:p.intents.reduce((last, i) => Math.max(last, depositTimes.get(i.id)), 0),
  }))) : null;
  const allocations = [];
  const caps = new Map();
  if (action === 'airdrop') {
    allocations.push({sourceRef:'airdrop:' + roundId, recipient:winnerKey, cards:ROUND_AIRDROP_CARD_REWARDS.normal});
  } else {
    for (const p of eligible) {
      const binding = bindings.referrals.get(p.walletKey);
      if (!binding) continue;
      const recipient = plainWallet(binding.wallet);
      if (recipient === p.walletKey) continue;
      let stake = 0n;
      for (const {id, amount} of p.intents) {
        if (binding.boundAt <= depositTimes.get(id)) stake += BigInt(amount);
      }
      if (!stake) continue;
      const stakeRaw = stake.toString();
      const used = caps.get(recipient) ?? 0;
      const reward = computeStakeReferralCards(stakeRaw, { remainingCapT1Eq:STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND-used });
      if (reward.t1Eq) caps.set(recipient,used+reward.t1Eq);
      allocations.push({ sourceRef:buildStakeReferralCreditId(roundId,p.walletKey), recipient,
        referee:p.walletKey, stakeRaw, cards:reward.cards, truncated:reward.truncated });
    }
  }
  // Keep the original history digest for ordinary draws. Only referral
  // approvals depend on the chain seconds of active, matched card deposits.
  const history = {...receipts, deposits:receipts.deposits.map(({timestamp, ...event}) => event)};
  const plan = {
    format:'a9-mainnet-card-settlement-v1', network:'mainnet', controller:addressKey(MAINNET_ROUND_CONTROLLER),
    action, roundId, snapshotHash:snapshot.evidenceHash, settlement:receipts.settlement,
    ...(bindings ? {referralHash:await sha256HexAsync({
      bindings:bindings.evidence, deposits:[...depositTimes],
    })} : {}),
    historyHash:await sha256HexAsync(history), participants, allocations,
    seedHash:snapshot.airdropSeedHash, winnerWallet:winnerKey,
  };
  return { plan:{...plan,evidenceHash:await sha256HexAsync(plan)}, snapshot, fingerprint, caps, referralGuards:bindings?.guards ?? [] };
}

export async function previewMainnetRewards(input) {
  const {plan} = await derive({...input, nowSec:input.nowSec ?? Math.floor(Date.now()/1000)});
  return plan;
}

// D1 batches roll back on the event_type NOT NULL constraint. Bind the exact
// reviewed input at commit, including all intents, even when the API retries.
function guard(db, predicate, args, key, detail, now) {
  return db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
    VALUES (?,CASE WHEN (${predicate}) THEN 'MAINNET_REWARD_CHECK' ELSE NULL END,?,?)`)
    .bind(key,...args,detail,now);
}

function lockEvidence(db, snapshot, fingerprint, now, replay) {
  const id = 'v17_reward_eligibility:' + snapshot.roundId;
  const detail = JSON.stringify({network:snapshot.network,roundController:snapshot.roundController,evidenceHash:snapshot.evidenceHash});
  const row = [snapshot.roundId,snapshot.network,snapshot.roundController,snapshot.statusCode,snapshot.settledAt,
    snapshot.settlementTxHash,snapshot.candleHash,snapshot.totalStakeRaw,snapshot.rewardBudgetRaw,
    snapshot.participantCount,snapshot.airdropSeedHash,snapshot.evidenceHash,canonicalStringify(snapshot)];
  const columns = 'round_id,network,round_controller,status_code,settled_at,settlement_tx_hash,candle_hash,total_stake_raw,reward_budget_raw,participant_count,airdrop_seed_hash,evidence_hash,snapshot_json';
  const marks = row.map(() => '?').join(',');
  const writes = [
    db.prepare(`INSERT INTO v17_round_finality_snapshots(${columns},created_at) VALUES (${marks},?)
      ON CONFLICT(round_id) DO NOTHING`).bind(...row,now),
    db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?,'V17_REWARD_ELIGIBILITY_FROZEN',?,?) ON CONFLICT(event_id) DO NOTHING`).bind(id,detail,now),
    guard(db,`EXISTS(SELECT 1 FROM v17_round_finality_snapshots WHERE (${columns})=(${marks}))
      AND EXISTS(SELECT 1 FROM quest_card_events WHERE event_id=? AND event_type='V17_REWARD_ELIGIBILITY_FROZEN' AND detail_json=?)
      AND (${stakeRows})=?`,[...row,id,detail,snapshot.roundId,fingerprint],
      'mainnet_guard:' + crypto.randomUUID(),snapshot.evidenceHash,now),
  ];
  // Never recreate a missing snapshot or freeze marker during a retry.
  return replay ? writes.slice(-1) : writes;
}

const DELIVERY_GROUP_SIZE = 64;
function deliveryStatements(db, engine, plan, caps, now) {
  const {roundId,action,seedHash,winnerWallet,evidenceHash,allocations} = plan;
  const channel = channels.get(action);
  const statements = [];
  const deliveries = [];
  // Bound each JSON parameter, not the transaction. A short insert must
  // roll back every group together with the quota debits and review.
  function insertGroups(sql, args, rows) {
    for (let i = 0; i < rows.length; i += DELIVERY_GROUP_SIZE) {
      const group = rows.slice(i, i + DELIVERY_GROUP_SIZE);
      statements.push(db.prepare(sql).bind(...args,JSON.stringify(group)),
        guard(db,'changes()=?',[group.length],'delivery_group:'+crypto.randomUUID(),evidenceHash,now));
    }
  }
  const pattern = action === 'airdrop' ? 'airdrop:' + roundId : 'stake_ref:' + roundId + ':%';
  statements.push(guard(db,`NOT EXISTS(SELECT 1 FROM quest_cards WHERE source_kind=? AND source_ref LIKE ?)
    AND NOT EXISTS(SELECT 1 FROM quest_card_promo_jobs WHERE channel=? AND source_ref LIKE ?)`,
    [channel,pattern,channel,pattern],'mainnet_inventory:'+action+':'+roundId,evidenceHash,now));
  if (action === 'airdrop') {
    statements.push(db.prepare(`INSERT INTO round_jackpot_draws(round_id,seed_hash,winner_wallet,prize_raw,status,created_at)
      VALUES (?,?,?,'0','CREDITED',?)`).bind(roundId,seedHash,winnerWallet,now));
  } else {
    statements.push(guard(db,`NOT EXISTS(SELECT 1 FROM stake_referral_credits WHERE round_id=?)
      AND NOT EXISTS(SELECT 1 FROM v17_stake_referral_caps WHERE round_id=?)`,[roundId,roundId],
      'mainnet_referrals:' + roundId,evidenceHash,now));
    insertGroups(`INSERT INTO v17_stake_referral_caps(round_id,referrer_key,used_t1_eq,updated_at)
      SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),? FROM json_each(?)`,
      [roundId,now], Array.from(caps, ([recipient,used]) => ['wallet:'+recipient,used]));
    insertGroups(`INSERT INTO stake_referral_credits
      (credit_id,round_id,referrer_wallet,referee_wallet,referee_reward_raw,commission_raw,status,created_at)
      SELECT json_extract(value,'$[0]'),?,json_extract(value,'$[1]'),json_extract(value,'$[2]'),
        json_extract(value,'$[3]'),'0','CREDITED',? FROM json_each(?)`,
      [roundId,now], allocations.map(a => [a.sourceRef,a.recipient,a.referee,a.stakeRaw]));
  }

  // Each credit still has its own completed job, including zero-card jobs
  // when the inviter has already reached the round limit.
  insertGroups(`INSERT INTO quest_card_promo_jobs
    (job_id,channel,source_ref,recipient_user_id,cards_json,status,created_at,updated_at)
    SELECT json_extract(value,'$[0]'),?,json_extract(value,'$[1]'),json_extract(value,'$[2]'),
      json_extract(value,'$[3]'),'COMPLETED',?,? FROM json_each(?)`,
    [channel,now,now], allocations.map(a =>
      ['qcpj_'+crypto.randomUUID(),a.sourceRef,a.recipient,JSON.stringify(a.cards)]));

  // One conditional debit per supply pool, retaining per-source quota evidence.
  const pools = new Map(), quotaEvents = [], cardRows = [];
  for (const {sourceRef,recipient,cards} of allocations) {
    for (const {tier,count,tradable,fusable} of cards) {
      const face = QUEST_CARD_TIERS[tier].faceValueRaw;
      const key = tier + ':' + Number(tradable);
      const pool = pools.get(key) ?? {tier,tradable,count:0};
      pool.count += count;
      pools.set(key,pool);
      quotaEvents.push(['quota:'+crypto.randomUUID(),JSON.stringify({channel,tier,count,sourceRef})]);
      for (let n=0;n<count;n++) {
        const cardId = 'qc_'+crypto.randomUUID().replaceAll('-','').slice(0,12);
        deliveries.push({cardId,sourceRef,recipient,tier,face});
        cardRows.push([cardId,recipient,tier,face,+tradable,+fusable,sourceRef]);
      }
    }
  }
  for (const {tier,count,tradable} of pools.values()) {
    statements.push(
      db.prepare(`UPDATE quest_card_promo_quotas SET minted_count=minted_count+?,updated_at=?
        WHERE channel=? AND tier=? AND reserved_count+minted_count+?<=cap_count`).bind(count,now,channel,tier,count),
      guard(db,'changes()=1',[],'quota_total:'+crypto.randomUUID(),JSON.stringify({channel,tier,count,roundId}),now),
      ...engine._batchDebit(tier,tradable,count,now,roundId,channel),
    );
  }
  insertGroups(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
    SELECT json_extract(value,'$[0]'),'MAINNET_REWARD_CHECK',json_extract(value,'$[1]'),? FROM json_each(?)`,
    [now], quotaEvents);
  insertGroups(`INSERT INTO quest_cards
    (card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
    SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[1]'),
      json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),
      ?,json_extract(value,'$[6]'),'OWNED',?,? FROM json_each(?)`,
    [channel,now,now], cardRows);
  return {statements,deliveries};
}

// Each SELECT uses at most 65 binds, including the channel. Query physical
// cards by source rather than by the known IDs so extras also fail review.
async function verifyCardRows(db, channel, allocations, deliveries) {
  const originals = new Map(deliveries.map(d => [d.cardId, d]));
  assert(originals.size === deliveries.length);
  for (let i = 0; i < allocations.length; i += DELIVERY_GROUP_SIZE) {
    const group = allocations.slice(i, i + DELIVERY_GROUP_SIZE);
    const refs = group.map(a => a.sourceRef);
    const marks = refs.map(() => '?').join(',');
    const [jobs, cards] = await db.batch([
      db.prepare(`SELECT source_ref,status,recipient_user_id,cards_json FROM quest_card_promo_jobs
        WHERE channel=? AND source_ref IN (${marks})`).bind(channel, ...refs),
      db.prepare(`SELECT source_ref,card_id,tier,face_value_raw,tradable,fusable,owner_wallet_key,owner_user_id
        FROM quest_cards WHERE source_kind=? AND source_ref IN (${marks})`).bind(channel, ...refs),
    ]);
    assert(jobs.success === true && cards.success === true && jobs.results.length === group.length);
    const jobsByRef = new Map(jobs.results.map(job => [job.source_ref, job]));
    const counts = new Map();
    for (const {sourceRef,recipient,cards:specs} of group) {
      const job = jobsByRef.get(sourceRef);
      assert(job?.status === 'COMPLETED' && job.recipient_user_id === recipient && job.cards_json === JSON.stringify(specs));
      counts.set(sourceRef, new Map(specs.map(spec => [spec.tier, spec.count])));
    }
    for (const c of cards.results) {
      const original = originals.get(c.card_id);
      const tiers = counts.get(c.source_ref);
      assert(tiers?.get(c.tier) > 0 && original?.sourceRef === c.source_ref && original.tier === c.tier &&
        original.face === c.face_value_raw && c.face_value_raw === QUEST_CARD_TIERS[c.tier].faceValueRaw &&
        c.tradable === 1 && c.fusable === 1 && c.owner_wallet_key === original.recipient &&
        c.owner_user_id === original.recipient && original.recipient === jobsByRef.get(c.source_ref).recipient_user_id);
      originals.delete(c.card_id);
      tiers.set(c.tier, tiers.get(c.tier) - 1);
    }
    for (const tiers of counts.values()) for (const remaining of tiers.values()) assert(remaining === 0);
  }
  assert(originals.size === 0);
  return deliveries.length;
}

// Reconcile the jobs with physical cards. A previously committed batch is
// never repaired or minted again from a partial ledger.
async function verifyDelivery(db, plan, caps, record) {
  const {roundId,action,allocations,seedHash,winnerWallet,evidenceHash} = plan;
  const channel = channels.get(action);
  const {deliveries,hash} = JSON.parse(record.detail_json);
  assert(hash === evidenceHash && Array.isArray(deliveries));
  if (action === 'airdrop') {
    const row = await db.prepare('SELECT * FROM round_jackpot_draws WHERE round_id=?').bind(roundId).first();
    assert(row?.status === 'CREDITED' && row.seed_hash === seedHash && row.winner_wallet === winnerWallet && row.prize_raw === '0');
  } else {
    const credits = await db.prepare('SELECT * FROM stake_referral_credits WHERE round_id=?').bind(roundId).all();
    const counters = await db.prepare('SELECT * FROM v17_stake_referral_caps WHERE round_id=?').bind(roundId).all();
    assert(credits.results.length === allocations.length && counters.results.length === caps.size);
    const byRef = new Map(allocations.map(a => [a.sourceRef, a]));
    assert(byRef.size === allocations.length);
    for (const row of counters.results) assert(row.referrer_key.startsWith('wallet:') && caps.get(row.referrer_key.slice(7)) === row.used_t1_eq);
    for (const row of credits.results) {
      const item = byRef.get(row.credit_id);
      assert(item && row.referrer_wallet === item.recipient && row.referee_wallet === item.referee &&
        row.referee_reward_raw === item.stakeRaw && row.status === 'CREDITED' && row.commission_raw === '0');
      byRef.delete(row.credit_id);
    }
  }
  return verifyCardRows(db, channel, allocations, deliveries);
}

export async function settleMainnetRewards(input) {
  const {db, questCardEngine, expectedEvidenceHash, audit, verifyBeforeWrite, nowSec = Math.floor(Date.now()/1000)} = input;
  assert(typeof verifyBeforeWrite === 'function' && audit?.operatorId && audit.jti && audit.scope === 'admin:write'
    && typeof audit.approvalId === 'string' && audit.approvalId.length > 0 && audit.approvalId.length <= 200
    && Array.isArray(audit.reviewerKeyIds) && audit.reviewerKeyIds.every(id => typeof id === 'string' && id.trim() && !id.includes(','))
    && new Set(audit.reviewerKeyIds).size >= 2
    && audit.reviewerKeyIds.join(',').length <= 200, 'MAINNET_APPROVAL_REQUIRED');
  const {plan, snapshot, fingerprint, caps, referralGuards} = await derive({...input,nowSec});
  const {action,roundId,evidenceHash,snapshotHash} = plan;
  assert(evidenceHash === expectedEvidenceHash, 'MAINNET_EVIDENCE_MISMATCH');
  const id = 'mainnet_card_settlement:' + action + ':' + roundId;
  const receipt = () => db.prepare("SELECT * FROM quest_card_events WHERE event_id=? AND event_type='MAINNET_CARD_SETTLED'").bind(id).first();
  let existing = await receipt();
  const auditStmt = () => createVerifiedAuditStatement(db,{
    ...audit,method:'POST',action:'v17.mainnet.'+action,statusCode:200,createdAt:nowSec,
    detail:{roundId,network:'mainnet',payloadSha256:evidenceHash,approvalId:audit.approvalId,
      reviewerKeyIds:audit.reviewerKeyIds.join(','),decision:existing?'duplicate':'credited'},
  });
  const checked = () => [
    ...(input.reviewGuard ? [input.reviewGuard()] : []),
    ...referralGuards.map(({predicate,args}) => guard(db,predicate,args,
      'mainnet_binding:' + crypto.randomUUID(),evidenceHash,nowSec)),
  ];
  const statements = lockEvidence(db,snapshot,fingerprint,nowSec,Boolean(existing));
  if (!existing) {
    const {statements:payments,deliveries} = deliveryStatements(db,questCardEngine,plan,caps,nowSec);
    statements.push(...payments,
      db.prepare(`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
        VALUES (?,'MAINNET_CARD_SETTLED',?,?,?)`).bind(id,audit.operatorId,JSON.stringify({hash:evidenceHash,deliveries}),nowSec));
  } else {
    await verifyDelivery(db,plan,caps,existing);
  }
  assert(await verifyBeforeWrite() !== false, 'MAINNET_APPROVAL_REQUIRED');
  try {
    await db.batch([...checked(),...statements,auditStmt()]);
  } catch (error) {
    // A concurrent identical request can win the primary-key race. Require a
    // fully matching receipt, including the cards, before reporting a replay.
    if (existing || !(existing = await receipt())) throw error;
    await verifyDelivery(db,plan,caps,existing);
    assert(await verifyBeforeWrite() !== false, 'MAINNET_APPROVAL_REQUIRED');
    await db.batch([...checked(),...lockEvidence(db,snapshot,fingerprint,nowSec,true),auditStmt()]);
  }
  const row = await receipt();
  assert(row);
  const cardCount = await verifyDelivery(db,plan,caps,row);
  return {action,roundId,evidenceHash,snapshotHash,status:'CREDITED',creditedCount:existing?0:plan.allocations.length,
    cardCount,duplicate:Boolean(existing),audit:'recorded'};
}
