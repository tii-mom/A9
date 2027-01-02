import {POOL_SKUS} from './paid-chest-rewards.mjs';
// A paid box is an entitlement, never a balance or a transferable asset.
// Amounts are exact raw integers. V10 identifies equal-amount outcomes with an immutable row ID.
import { blindChestSpec, sealedReward as rewardAt, vaultCardSlots } from './paid-chest-rewards.mjs';
import { checkoutSourceAvailable, readCheckoutQuote } from './presale-checkout-quote.mjs';
import { addressKey } from './ton-address.mjs';
import { derivePayoutQueryId, PresaleError } from './presale-hotwallet.mjs';

export const isOpening = id => typeof id === 'string' && /^box_[0-9a-f]{32}$/.test(id);
const fail = (code = 'BOX_REVIEW_REQUIRED', message = '秘境记录待核实', status = 409) => {
  const error = new PresaleError(code,message);
  error.status = error.httpStatus = status;
  throw error;
};
export function aggregateBoxes(sku, rows, count) {
  if (!Array.isArray(rows) || rows.length !== count) return null;
  let sum = 0n;
  const totals = {};
  for (const item of rows) {
    const row = rewardAt(sku,item?.a9Raw,item?.rewardId);
    if (!row) return null;
    sum += BigInt(row.a9Raw);
    for (const {tier,count} of row.cards) totals[tier] = (totals[tier] || 0) + count;
  }
  return {a9Raw:String(sum), cards:Object.entries(totals).map(([tier,count])=>({tier,count}))};
}

function present(row, reveal = false) {
  const reward = row.openingId || reveal ? rewardAt(row.skuId,row.raw,row.reward_id) : null;
  if ((row.openingId || reveal) && !reward) fail();
  const delivered = !!row.paid && !!row.cards;
  return {orderId:row.orderId, number:row.number, skuId:row.skuId, quantity:row.quantity,
    createdAt:row.createdAt, openingId:row.openingId, openedAt:row.openedAt ?? null,
    a9Delivered:!!row.paid, cardsDelivered:!!row.cards, payoutTxHash:row.hash ?? null,
    status:!row.openingId ? 'SEALED' : delivered ? 'DELIVERED' : row.review ? 'REVIEW' : 'PENDING',
    reward:reward ? {...(reward.rewardId ? {rewardId:reward.rewardId} : {}), a9Raw:reward.a9Raw, cards:reward.cards.map(({tier,count})=>({tier,count}))} : null};
}

async function ownedRows(repo, owner, orderIds) {
  const {walletKey, accountId, network} = owner;
  if (repo.db) {
    const {results} = await repo.db.prepare(`SELECT i.*, i.order_id AS orderId, i.box_no AS number, i.a9_raw AS raw,
      o.sku_id AS skuId,o.created_at AS createdAt,o.wallet_address AS wallet,
      json_extract(o.checkout_quote_json,'$.quantity') AS quantity,i.opening_id AS openingId,
      b.created_at AS openedAt,b.recipient_tx_hash AS hash, i.cards_delivered_at IS NOT NULL AS cards,
      p.status='CONFIRMED' AND b.recipient_tx_hash IS NOT NULL AS paid,
      p.status='NEEDS_REVIEW' OR j.status IN ('NEEDS_REVIEW','DEAD_LETTER') AS review
      FROM presale_orders o JOIN presale_box_items i USING(order_id)
      LEFT JOIN presale_box_openings b ON i.opening_id=b.opening_id
      LEFT JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id
      LEFT JOIN quest_card_chest_jobs j ON o.order_id=j.order_id
      WHERE o.wallet_key=? AND o.tg_user_id=? AND json_extract(o.checkout_quote_json,'$.network')=?
        AND o.status IN ('BOX_STORED','COMPLETED') AND o.bonus_rolled=1
        ${orderIds ? 'AND o.order_id IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY o.created_at DESC,o.order_id,i.box_no`).bind(walletKey,accountId,network,
        ...(orderIds ? [JSON.stringify(orderIds)] : [])).all();
    return results;
  }
  const rows = [];
  for (const o of repo.orders.values()) {
    if (!o.boxItems || o.walletKey !== walletKey || o.tgUserId !== accountId ||
        readCheckoutQuote(o)?.network !== network || (orderIds && !orderIds.includes(o.orderId))) continue;
    o.boxItems.forEach((item,index)=>rows.push({orderId:o.orderId, number:index+1, raw:item.reward.a9Raw, reward_id:item.reward.rewardId,
      skuId:o.skuId, createdAt:o.createdAt, quantity:o.boxItems.length, wallet:o.walletAddress,
      openingId:item.openingId, openedAt:item.openedAt, paid:item.paid, cards:item.cardsDelivered,
      hash:item.hash, review:repo.payouts.get('a9:'+item.openingId)?.status === 'NEEDS_REVIEW'}));
  }
  return rows.sort((a,b)=>b.createdAt-a.createdAt);
}
export async function listVault(repo, owner) {
  return (await ownedRows(repo,owner)).map(row=>present(row));
}

const invalidSelection = () => fail('INVALID_BOX_SELECTION','请每次选择一个秘境开启',400);
// Keep canonical validation for previously accepted openings. A historical
// receipt can cover up to 100 boxes and must still replay and settle exactly.
function selection(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) invalidSelection();
  const seen = new Set();
  return items.map(item=>{
    if (!item || typeof item.orderId !== 'string' || !/^[a-f0-9]{32}$/.test(item.orderId)
        || !Number.isInteger(item.number) || item.number < 1 || item.number > 10 ||
        Object.keys(item).length !== 2) invalidSelection();
    const key = item.orderId + ':' + item.number;
    if (seen.has(key)) invalidSelection();
    seen.add(key);
    return {orderId:item.orderId,number:item.number};
  }).sort((a,b)=>a.orderId.localeCompare(b.orderId) || a.number-b.number);
}
const choose = (rows,items) => items.map(({orderId,number})=>{
  const row = rows.find(r=>r.orderId===orderId && r.number===number);
  if (!row) fail('BOX_NOT_FOUND','未找到该秘境',404);
  return row;
});
const sum = rows => String(rows.reduce((total,r)=>total + BigInt(r.raw),0n));

export async function openVault(engine, owner, input, key, now) {
  const repo = engine.repo;
  if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(key))
    fail('IDEMPOTENCY_KEY_REQUIRED','缺少开启请求编号',400);
  const items = selection(input);
  const ids = [...new Set(items.map(i=>i.orderId))];
  const json = JSON.stringify(items);
  const {walletKey,accountId,network} = owner;
  const bytes = new TextEncoder().encode(JSON.stringify(['box-open-v1',network,walletKey,accountId,key]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const id = 'box_' + Array.from(digest.slice(0,16),n=>n.toString(16).padStart(2,'0')).join('');
  const replay = async () => {
    const found = repo.db ? await repo.db.prepare('SELECT items_json FROM presale_box_openings WHERE opening_id=?')
      .bind(id).first() : repo.openings?.get(id);
    if (!found) return null;
    if (found.items_json !== json) fail('IDEMPOTENCY_CONFLICT','开启请求编号已用于其他秘境');
    const rows = choose(await ownedRows(repo,owner,ids),items);
    if (rows.some(r=>r.openingId!==id)) fail();
    return {openingId:id,boxes:rows.map(row=>present(row))};
  };
  const previous = await replay();
  if (previous) return previous;
  // Both Direct and ordinary orders pass this point. Only an exact replay
  // above can return a historical multi-box result, never start a new one.
  if (items.length !== 1) invalidSelection();
  const [{orderId,number}] = items;
  const [row] = choose(await ownedRows(repo,owner,ids),items);
  const conflict = () => fail('BOX_ALREADY_OPENED','该秘境已开启，请刷新查看记录');
  if (row.openingId) return await replay() ?? conflict();
  if (addressKey(row.wallet)!==walletKey || !rewardAt(row.skuId,row.raw,row.reward_id)) fail();
  const amount = row.raw;
  const query = await derivePayoutQueryId({orderId:id});
  const db = repo.db;
  if (db) {
    try {
      // The payment, ownership and single-slot checks remain atomic. If
      // another device already opened the box, the whole batch rolls back.
      await db.batch([
        db.prepare(`INSERT INTO presale_box_openings
          (opening_id,wallet_key,account_id,network,items_json,created_at) VALUES (?,?,?,?,?,?)`)
          .bind(id,walletKey,accountId,network,json,now),
        db.prepare(`UPDATE presale_box_items SET opening_id=?
          WHERE order_id=? AND box_no=? AND opening_id IS NULL AND EXISTS (
            SELECT 1 FROM presale_orders o WHERE o.order_id=presale_box_items.order_id
              AND o.status='BOX_STORED' AND o.wallet_key=? AND o.tg_user_id=? AND o.bonus_rolled=1
              AND json_extract(o.checkout_quote_json,'$.network')=?)`).bind(id,orderId,number,walletKey,accountId,network),
        db.prepare(`INSERT INTO presale_payouts
          (payout_id,order_id,kind,recipient,amount,query_id,status,attempts,ambiguous,created_at,updated_at)
          VALUES (?,?,'A9',?,CASE WHEN changes()=1 AND
            (SELECT SUM(CAST(a9_raw AS INTEGER)) FROM presale_box_items WHERE opening_id=?)=CAST(? AS INTEGER)
            THEN ? ELSE NULL END,?,'PENDING',0,0,?,?)`)
          .bind('a9:'+id,id,row.wallet,id,amount,amount,query,now,now),
      ]);
    } catch (error) {
      const raced = await replay();
      if (raced) return raced;
      if (choose(await ownedRows(repo,owner,ids),items).some(r=>r.openingId)) conflict();
      throw error;
    }
  } else {
    repo.openings ??= new Map();
    if (repo.openings.has(id)) return replay();
    const order = repo.orders.get(orderId);
    const target = order.boxItems[number-1];
    if (target.openingId) conflict();
    repo.openings.set(id,{items_json:json,wallet_key:walletKey,account_id:accountId,network});
    Object.assign(target,{openingId:id,openedAt:now});
    order.openedCount = order.boxItems.filter(i=>i.openingId).length;
    repo.payouts.set('a9:'+id,{payoutId:'a9:'+id,orderId:id,kind:'A9',recipient:row.wallet,
      inboundTxHash:null,amount,queryId:query,status:'PENDING',attempts:0,ambiguous:false,
      txHash:null,lastError:null,createdAt:now,updatedAt:now});
  }
  return replay();
}

// Check every funding receipt before a send, including combined orders.
// Keep the immutable snapshots for atomic checks at claim, broadcast and receipt.
export async function verifyOpening(engine,p) {
  const repo = engine.repo;
  const b = repo.db ? await repo.db.prepare('SELECT * FROM presale_box_openings WHERE opening_id=?')
    .bind(p.orderId).first() : repo.openings?.get(p.orderId);
  if (!b || b.recipient_tx_hash || p.kind !== 'A9' || p.payoutId !== 'a9:'+p.orderId || p.inboundTxHash ||
      b.wallet_key !== addressKey(p.recipient) || b.network !== engine.network) fail();
  const items = selection(JSON.parse(b.items_json));
  const ids = [...new Set(items.map(i=>i.orderId))];
  const all = await ownedRows(repo,{network:b.network,accountId:b.account_id,walletKey:b.wallet_key},ids);
  const rows = choose(all,items);
  if (rows.some(r=>r.openingId!==p.orderId) || sum(rows) !== String(p.amount) ||
      all.filter(r=>r.openingId===p.orderId).length !== items.length) fail();
  const parents = [];
  for (const id of ids) {
    const o = await repo.getOrder(id);
    const quote = readCheckoutQuote(o);
    const group = all.filter(r=>r.orderId===id);
    if (!quote?.quantity || !checkoutSourceAvailable(quote,engine) || !o.bonusRolled ||
        o.status!=='BOX_STORED' || o.walletKey!==b.wallet_key || o.tgUserId!==b.account_id ||
        addressKey(o.walletAddress)!==o.walletKey || quote.quantity!==group.length ||
        group.some((r,i)=>r.number!==i+1 || !rewardAt(o.skuId,r.raw,r.reward_id)) ||
        BigInt(sum(group))!==BigInt(o.a9AmountRaw)+BigInt(o.bonusA9Raw)) fail();
    const {received:r,error} = await engine._payoutInbound({...o,kind:'A9'});
    if (error || r.anomalyStatus || addressKey(r.sender)!==o.walletKey ||
        String(r.valueNano)!==quote.payTonNano || r.memo!==o.memo ||
        (r.toAddress && addressKey(r.toAddress)!==addressKey(quote.payTo))) fail();
    parents.push({id,quote:o.checkoutQuoteJson,hash:o.inboundTxHash,sender:r.sender,
      wallet:o.walletAddress,bonus:String(o.bonusA9Raw),direct:o.direct});
  }
  return {orderId:p.orderId,direct:parents.some(o=>o.direct),status:'PAYOUT_PENDING',
    items,parents,account:b.account_id,network:b.network,key:b.wallet_key};
}

export function openingGuard(checkout,p) {
  if (!checkout?.parents?.length || checkout.orderId !== p.orderId) return {sql:' AND 0',vals:[]};
  return {sql:` AND payout_id=? AND kind='A9' AND order_id=? AND inbound_tx_hash IS NULL
    AND recipient=? AND amount=? AND query_id=? AND tx_hash IS ? AND status=? AND attempts=? AND ambiguous=?
    AND EXISTS (SELECT 1 FROM presale_box_openings b WHERE b.opening_id=presale_payouts.order_id
      AND b.wallet_key=? AND b.account_id=? AND b.network=? AND b.items_json=? AND b.recipient_tx_hash IS NULL
      AND (SELECT COUNT(*) FROM presale_box_items i WHERE i.opening_id=b.opening_id)=json_array_length(b.items_json)
      AND (SELECT SUM(CAST(i.a9_raw AS INTEGER)) FROM presale_box_items i WHERE i.opening_id=b.opening_id)
          =CAST(presale_payouts.amount AS INTEGER)
      AND (SELECT COUNT(*) FROM json_each(?) j JOIN presale_orders o ON o.order_id=json_extract(j.value,'$.id')
         JOIN presale_inbound_txs t ON t.tx_hash=o.inbound_tx_hash AND t.order_id=o.order_id
         WHERE o.status='BOX_STORED' AND o.wallet_key=b.wallet_key AND o.tg_user_id=b.account_id
           AND o.checkout_quote_json=json_extract(j.value,'$.quote') AND o.wallet_address=json_extract(j.value,'$.wallet')
           AND o.bonus_rolled=1 AND o.bonus_a9_raw=json_extract(j.value,'$.bonus')
           AND o.inbound_tx_hash=json_extract(j.value,'$.hash') AND t.sender=json_extract(j.value,'$.sender')
           AND t.decision='CONFIRM' AND t.anomaly_status IS NULL AND t.memo=o.memo
           AND t.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
           AND NOT EXISTS (SELECT 1 FROM presale_payouts r WHERE r.inbound_tx_hash=t.tx_hash OR r.order_id=o.order_id))=?)`,
    vals:[p.payoutId,p.orderId,p.recipient,String(p.amount),String(p.queryId),p.txHash ?? null,p.status,
      p.attempts,+p.ambiguous,checkout.key,checkout.account,checkout.network,JSON.stringify(checkout.items),
      JSON.stringify(checkout.parents),checkout.parents.length]};
}

export async function completeOpening(db,p,r,now,lock,checkout) {
  const guard = openingGuard(checkout,p);
  const id = p.orderId;
  const parents = `SELECT DISTINCT order_id FROM presale_box_items WHERE opening_id=?`;
  const settled = `SELECT order_id FROM presale_orders WHERE status='COMPLETED' AND order_id IN (${parents})`;
  if (!checkout || !['PENDING','BROADCASTING','RETRY','SENT'].includes(p.status)) return false;
  const out = await db.batch([
    db.prepare(`UPDATE presale_payouts SET status='CONFIRMED',tx_hash=?,ambiguous=0,last_error=NULL,updated_at=?
      WHERE payout_id=?${lock.sql}${guard.sql}`).bind(r.senderTxHash,now,p.payoutId,...lock.vals,...guard.vals),
    db.prepare(`UPDATE presale_box_openings SET recipient_tx_hash=?,message_hash=?,delivered_at=?
      WHERE opening_id=? AND recipient_tx_hash IS NULL AND changes()=1`).bind(r.recipientTxHash,r.messageHash,now,id),
    // D1 meta.changes includes projection triggers. Read the directly affected row only.
    db.prepare('SELECT changes() AS affected'),
    db.prepare(`UPDATE presale_orders SET status='COMPLETED',payout_tx_hash=?,updated_at=?
      WHERE order_id IN (${parents}) AND status='BOX_STORED' AND changes()=1
       AND NOT EXISTS (SELECT 1 FROM presale_box_items x LEFT JOIN presale_box_openings b USING(opening_id)
          WHERE x.order_id=presale_orders.order_id AND b.recipient_tx_hash IS NULL)`).bind(r.recipientTxHash,now,id),
    db.prepare(`INSERT INTO quest_card_chest_jobs(order_id,completed_at,next_attempt_at)
      SELECT DISTINCT i.order_id,?,? FROM presale_box_items i JOIN presale_box_openings b USING(opening_id)
      WHERE i.opening_id=? AND b.recipient_tx_hash=? AND i.cards_delivered_at IS NULL
      ON CONFLICT(order_id) DO UPDATE SET status='PENDING',attempts=0,last_error=NULL,next_attempt_at=excluded.next_attempt_at
        WHERE quest_card_chest_jobs.status='DONE'`).bind(now,now,id,r.recipientTxHash),
    db.prepare(`UPDATE presale_gram_reservations SET status='FULFILLED',release_reason='A9_CONFIRMED',updated_at=?
      WHERE status IN ('PAID_ACTIVE','RESERVED') AND order_id IN (${settled})`).bind(now,id),
    db.prepare(`UPDATE quest_card_promo_jobs SET cards_json=(
        SELECT json_array(json_object('tier',promo_card_tier,'count',promo_card_count,
          'tradable',json('true'),'fusable',json('true'))) FROM presale_order_reservations
          WHERE order_id=quest_card_promo_jobs.source_ref AND promo_card_status='RESERVED')
      WHERE channel='CHEST_REFERRAL' AND status='PENDING' AND cards_json='[]' AND source_ref IN (${settled})
        AND EXISTS(SELECT 1 FROM presale_order_reservations WHERE order_id=source_ref AND promo_card_status='RESERVED')`).bind(id)
  ]);
  return out[2].results[0].affected===1;
}

// The signed SKU fixes the slot stride, including for retries and out-of-order openings.
// Each mint consumes one held card and closes the corresponding slot atomically.
export async function mintOpenedCards(db,engine,job,now,{auditOnly=false}={}) {
  const id = job.order_id;
  const uid = job.tg_user_id;
  const invalid = () => fail('CHEST_RECONCILIATION_REQUIRED','秘境发卡记录待核实');
  const {results:rows} = await db.prepare(`SELECT i.*,b.recipient_tx_hash,
      p.status='CONFIRMED' AND p.kind='A9' AND p.tx_hash IS NOT NULL AND b.wallet_key=o.wallet_key
      AND b.account_id=o.tg_user_id AND b.network=json_extract(o.checkout_quote_json,'$.network')
      AND p.amount=CAST((SELECT SUM(CAST(y.a9_raw AS INTEGER)) FROM presale_box_items y
        WHERE y.opening_id=i.opening_id) AS TEXT) AS valid,p.recipient
    FROM presale_box_items i JOIN presale_orders o USING(order_id)
    LEFT JOIN presale_box_openings b ON i.opening_id=b.opening_id
    LEFT JOIN presale_payouts p ON p.payout_id='a9:'||i.opening_id AND p.order_id=i.opening_id
    WHERE i.order_id=? AND o.status IN ('BOX_STORED','COMPLETED') AND o.wallet_key=?
      AND o.tg_user_id=? AND o.checkout_quote_json=? ORDER BY i.box_no`)
    .bind(id,job.wallet_key,uid,job.checkout_quote_json).all();
  const quote = JSON.parse(job.checkout_quote_json);
  const stride = vaultCardSlots(job.sku_id);
  const total = aggregateBoxes(job.sku_id,rows.map(r=>({a9Raw:r.a9_raw,rewardId:r.reward_id})),quote.quantity);
  if (!total || BigInt(total.a9Raw)!==BigInt(quote.baseA9Raw)+BigInt(job.bonus_a9_raw)) invalid();
  const {results:holds} = await db.prepare(`SELECT pool_key,batch_round_id,sum(reserved_count) reserved_count,
    CASE WHEN sum(reserved_count)>0 THEN 'RESERVED' WHEN max(status='CONSUMED')=1 THEN 'CONSUMED' ELSE 'RELEASED' END status,
    sum(initial_count) initial_count,
    (SELECT COUNT(*) FROM quest_card_chest_drop_plans p WHERE p.order_id=r.owner_ref
      AND p.tier||'_TRADABLE'=r.pool_key AND p.status='MINTED') AS minted
    FROM quest_card_supply_reservations r WHERE owner_ref=? AND owner_type='CHEST' GROUP BY pool_key,batch_round_id`).bind(id).all();
  for (const {tier,count} of total.cards) {
    const hold = holds.find(h=>h.pool_key===tier+'_TRADABLE');
    const max = Math.max(...blindChestSpec(job.sku_id).blindRewards.map(r=>r.cards.find(c=>c.tier===tier)?.count ?? 0));
    if (!hold || (POOL_SKUS.includes(job.sku_id)?hold.initial_count<count||hold.initial_count>max*quote.quantity:hold.initial_count!==max*quote.quantity) || hold.reserved_count+hold.minted!==count ||
        hold.status!==(hold.reserved_count ? 'RESERVED':'CONSUMED')) invalid();
  }
  for (const [index,row] of rows.entries()) {
    if (row.box_no!==index+1) invalid();
    if (!row.recipient_tx_hash) continue;
    if (!row.valid || addressKey(row.recipient)!==job.wallet_key) invalid();
    if (row.cards_delivered_at!=null && !auditOnly) continue;
    const tiers = rewardAt(job.sku_id,row.a9_raw,row.reward_id).cards.flatMap(c=>Array(c.count).fill(c.tier));
    if (!tiers.length || tiers.length>stride) invalid();
    const start=index*stride;
    if (!auditOnly) await db.prepare(`INSERT INTO quest_card_chest_drop_plans
      (order_id,slot_index,user_id,wallet_key,sku_id,tier,is_bonus,round_id,enforce_supply_cap,status,card_id,created_at,updated_at)
      SELECT ?,?+key,?,?,?,value,0,0,0,'PLANNED',NULL,?,? FROM json_each(?) WHERE true
      ON CONFLICT(order_id,slot_index) DO NOTHING`)
      .bind(id,start,uid,job.wallet_key,job.sku_id,now,now,JSON.stringify(tiers)).run();
    const {results:slots} = await db.prepare(`SELECT * FROM quest_card_chest_drop_plans
      WHERE order_id=? AND slot_index BETWEEN ? AND ? ORDER BY slot_index`).bind(id,start,start+stride-1).all();
    if (tiers.length!==slots.length) invalid();
    for (const [n,slot] of slots.entries()) {
      if (slot.slot_index!==start+n || slot.user_id!==uid || slot.wallet_key!==job.wallet_key ||
          slot.tier!==tiers[n] || slot.sku_id!==job.sku_id || slot.is_bonus || slot.enforce_supply_cap) invalid();
      if (slot.status==='MINTED' && slot.card_id) continue;
      if (auditOnly || slot.status!=='PLANNED' || slot.card_id) invalid();
      await engine.mintCard({userId:uid,walletAddress:job.wallet_address,tier:slot.tier,tradable:true,
        sourceKind:'CHEST',sourceRef:id,roundId:0,chestSlotIndex:slot.slot_index,
        supplyReservation:{ownerType:'CHEST',ownerRef:id,batchRoundId:holds[0].batch_round_id}},now);
    }
    const proof = `(SELECT count(DISTINCT c.card_id) FROM quest_card_chest_drop_plans d
      JOIN quest_cards c ON d.card_id=c.card_id
      WHERE d.order_id=? AND d.slot_index BETWEEN ? AND ? AND d.status='MINTED'
        AND c.tier=d.tier AND c.source_ref=d.order_id AND c.source_kind='CHEST')=?`;
    const values = [id,row.box_no,id,start,start+stride-1,tiers.length];
    if (!auditOnly) {
      const result = await db.prepare(`UPDATE presale_box_items SET cards_delivered_at=?
        WHERE order_id=? AND box_no=? AND cards_delivered_at IS NULL AND ${proof}`)
        .bind(now,...values).run();
      if (result.meta.changes===1) continue;
    }
    // A renewed lease may have completed the same slot before this worker.
    if (!await db.prepare(`SELECT 1 FROM presale_box_items WHERE order_id=? AND box_no=?
        AND cards_delivered_at IS NOT NULL AND ${proof}`).bind(...values).first()) invalid();
  }
}
