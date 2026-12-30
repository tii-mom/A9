// Offline candidate rehearsal only. No production binding, endpoint, signer or RPC defaults.
// scan and verify must be independent trusted readers, never browser-supplied assertions.
import {D1PresaleRepo} from '../../src/d1-presale-repo.mjs';
import {buildV15PresaleTx} from '../../src/vendor/v15-tx.js';
import {PresaleEngine,conflictingScan,fullChainHash,inboundHashKeys} from '../../src/presale-hotwallet.mjs';
import {pinnedWalletAddress} from '../../src/v175/address.mjs';
import {parseTonAddress,normalizeTonAddress} from '../../src/ton-address.mjs';
import {readCheckoutQuote} from '../../src/presale-checkout-quote.mjs';
import {ALL_CHEST_CATALOG,CHEST_REFUND_GAS_NANO} from '../../src/chest-engine.mjs';
import {BLIND_CHEST_VERSION,blindRewardForBonus} from '../../src/paid-chest-rewards.mjs';
import {directSchemaCheck,directManifest} from '../../src/direct-schema.mjs';

function keyOf(address){
  const parsed=parseTonAddress(address);
  return parsed?.workchain===0 && !parsed.testOnly ? normalizeTonAddress(address) : null;
}
// Accept only canonical raw and CRC-checked, unmixed mainnet encodings for new evidence.
const friendly=/^(?:[A-Za-z0-9_-]{48}|[A-Za-z0-9+/]{48})$/;
const evidenceKey=a=>typeof a==='string' && (/^0:[0-9a-f]{64}$/i.test(a)||friendly.test(a)) ? keyOf(a) : null;
const reviewJoin=`JOIN wallet_payment_intents w ON w.intent_id='web17-pay:'||o.order_id
  AND w.wallet_key=o.wallet_key AND w.network='-239' AND w.action='presale' AND w.status='VERIFIED'
  AND w.direct_proof IS NULL AND w.consumed_at IS NULL AND w.amount=i.value_nano
  AND i.direct_reader=0 AND i.refund_to IS NULL AND i.anomaly_status IS NULL`;
const reviewBytes=`json_array(i.sender,i.to_address,i.created_at,w.target_address,
  w.payload_hash,w.created_at,w.expires_at,o.created_at,o.expires_at,o.ton_nano,o.sku_id,o.memo)`;

// This snapshot is an additional binding, never a substitute for either independent chain reader.
async function reviewedLegacy(db,o,q,target){
  const w=await db.prepare(`SELECT w.*,i.created_at AS paid_at,${reviewBytes} AS binding FROM presale_orders o
    JOIN presale_inbound_txs i ON i.order_id=o.order_id AND i.tx_hash=o.inbound_tx_hash ${reviewJoin}
    WHERE o.order_id=? AND i.sender=? AND i.to_address=? AND i.value_nano=?`)
    .bind(o.orderId,o.walletKey.toUpperCase(),target.toUpperCase(),q.payTonNano).first();
  if(!w||w.target_address!==target||![w.created_at,w.expires_at,w.paid_at].every(Number.isSafeInteger)
    ||w.created_at<o.createdAt||w.created_at>w.paid_at||w.paid_at>=w.expires_at||w.expires_at<=w.created_at
    ||w.expires_at>Math.min(w.created_at+300,o.expiresAt-30))return null;
  const input=buildV15PresaleTx({payTo:q.payTo,tonNano:q.payTonNano,memo:o.memo,network:q.network,
    nowSec:w.created_at,expiresAt:o.expiresAt});
  input.validUntil=w.expires_at;
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(input)));
  const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
  return digest===w.payload_hash ? w.binding : null;
}

// Exact aliases remain byte-sensitive. The hex list contains only lowercase
// 64-digit or 0x-prefixed keys, including legacy omitted leading zeroes.
const duplicate=(column,source='?')=>`(${column} IN (SELECT value FROM json_each(${source==='?'?'?':source+",'$.exact'"})) OR
    lower(${column}) IN (SELECT value FROM json_each(${source==='?'?'?':source+",'$.hex'"})))`;

// Revalidate the immutable, independently recovered rows in the activation
// batch itself. Staging can race a ledger writer even after the last page.
// Group predicates to stay within D1's expression-depth budget.
const invalidLegacy=`EXISTS (SELECT 1 FROM direct_receipts r WHERE r.legacy_binding IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM presale_orders o
    JOIN presale_inbound_txs i ON i.order_id=o.order_id AND i.tx_hash=o.inbound_tx_hash
    JOIN presale_payouts p ON p.order_id=o.order_id AND p.payout_id='a9:'||o.order_id
    LEFT ${reviewJoin}
    WHERE (o.order_id=r.order_id AND o.direct_entry=0 AND o.status='COMPLETED' AND o.last_error IS NULL)
      AND (o.wallet_address=o.wallet_key AND o.wallet_key=r.recipient AND o.checkout_quote_json=r.quote)
      AND (o.open_mode=json_extract(r.quote,'$.openMode') AND o.refund_ton_nano='0')
      AND (o.created_at=json_extract(r.quote,'$.createdAt') AND o.expires_at=json_extract(r.quote,'$.expiresAt')
        AND o.sku_id=json_extract(r.quote,'$.skuId') AND o.ton_nano=json_extract(r.quote,'$.principalNano'))
      AND (i.tx_hash=r.inbound AND i.memo=o.memo AND i.decision='CONFIRM'
        AND i.value_nano=json_extract(r.quote,'$.payTonNano'))
      AND (p.status='CONFIRMED' AND p.ambiguous=0 AND p.last_error IS NULL AND p.kind='A9')
      AND (p.inbound_tx_hash=r.inbound AND p.recipient=r.recipient AND p.amount=r.amount)
      AND EXISTS (SELECT 1 FROM direct_order_rewards a WHERE a.order_id=o.order_id AND a.amount=r.amount)
      AND (p.query_id=r.query_id AND p.tx_hash=r.debit AND o.payout_tx_hash=r.credit)
      AND (p.payout_id=json_extract(r.legacy_binding,'$.payout') AND i.created_at=json_extract(r.legacy_binding,'$.paidAt'))
      AND CASE WHEN json_type(r.legacy_binding,'$.review')='null' THEN
        i.sender=o.wallet_key AND i.to_address=json_extract(r.quote,'$.payTo')
      ELSE w.intent_id IS NOT NULL AND ${reviewBytes}=json_extract(r.legacy_binding,'$.review') END
      AND (SELECT count(*) FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo
        OR ${duplicate('tx_hash','r.legacy_binding')})=1
      AND (SELECT count(*) FROM presale_payouts WHERE order_id=o.order_id
        OR ${duplicate('inbound_tx_hash','r.legacy_binding')})=1))`;

export async function restoreReceipt(db,id,{hot,master,sale,scan,verify}){
  if(typeof scan!=='function'||typeof verify!=='function'||![hot,master,sale].every(k=>k && k===keyOf(k)))return false;
  const repo=new D1PresaleRepo({db});
  const o=await repo.getOrder(id),p=await repo.getPayout('a9:'+id);
  if(!o || o.direct || o.status!=='COMPLETED'||o.walletAddress!==o.walletKey||keyOf(o.walletKey)!==o.walletKey
    || !p || p.kind!=='A9'||p.status!=='CONFIRMED'||p.ambiguous||p.orderId!==id||p.inboundTxHash!==o.inboundTxHash
    || p.recipient!==o.walletKey||o.memo!=='buy:'+id)return false;
  const q=readCheckoutQuote(o),sku=ALL_CHEST_CATALOG[o.skuId];
  if(q?.chestRewardVersion===BLIND_CHEST_VERSION){
    if(!o.bonusRolled||blindRewardForBonus(o.skuId,o.bonusA9Raw)?.a9Raw!==p.amount)return false;
  }else if(o.bonusA9Raw!==0n||p.amount!==String(o.a9AmountRaw))return false;
  const legacy=/^[A-Za-z0-9+/]{43}=$/.test(o.inboundTxHash),hash=fullChainHash(o.inboundTxHash);
  const target=legacy ? evidenceKey(q?.payTo) : q?.payTo;
  if(!hash||(!legacy&&hash!==o.inboundTxHash)||!sku||q?.version!==2||q.network!=='mainnet'||q.expiresAt!==o.expiresAt
    ||(legacy ? (!friendly.test(q.payTo)||evidenceKey(q.jettonMasterAddress)!==master
      ||o.openMode!=='INSTANT'||JSON.stringify(q)!==o.checkoutQuoteJson||q.refundFeeNano!==CHEST_REFUND_GAS_NANO)
      : q.jettonMasterAddress!==master)
    || ![sale,hot].includes(target)||q.baseA9Raw!==sku.baseA9Raw||q.payTonNano!==sku.totalPayNano
    ||q.principalNano!==sku.priceNano||q.deliveryFeeNano!==sku.deliveryFeeNano)return false;
  const review=legacy ? await reviewedLegacy(db,o,q,target) : null;
  if(legacy&&!review)return false;
  const page=await scan(target,{startUtime:o.createdAt,requireMasterchainFinality:true,requireCursorMatch:true});
  if(conflictingScan(page)||page.scanComplete!==true||page.reachedCursor!==true
      ||!Number.isSafeInteger(page.verifiedHead)||!Array.isArray(page.transfers))return false;
  const hits=page.transfers.filter(t=>t.memo===o.memo||fullChainHash(t.txHash)===hash);
  const tx=hits[0];
  if(hits.length!==1||(tx.txHash!==o.inboundTxHash&&tx.txHash!==hash)||tx.memo!==o.memo
      ||tx.finality!=='finalized'||tx.emulated||tx.trace_incomplete||!Number.isSafeInteger(tx.mcBlockSeqno)
      ||tx.mcBlockSeqno<=0||tx.mcBlockSeqno>page.verifiedHead||!Number.isSafeInteger(tx.utime)
      ||tx.utime<o.createdAt||tx.utime>o.expiresAt||evidenceKey(tx.from)!==o.walletKey||evidenceKey(tx.to)!==target
      ||String(tx.valueNano)!==q.payTonNano)return false;
  const engine=new PresaleEngine({repo,network:'mainnet',hotWalletAddress:hot,saleWalletAddress:sale,jettonMasterAddress:master});
  const result=await engine._verifyReceipt(p,verify,null,{preflight:false});
  const r=result?.a9Receipt;
  if(result?.state!=='CONFIRMED'||!r||r.queryId!==p.queryId||r.senderTxHash!==p.txHash
    ||r.recipientTxHash!==o.payoutTxHash||[p.txHash,o.payoutTxHash,r.messageHash].includes(hash)
    ||r.senderWallet!==await pinnedWalletAddress({owner:hot,jettonMaster:master})
    ||r.recipientWallet!==await pinnedWalletAddress({owner:o.walletKey,jettonMaster:master}))return false;
  // Recheck original snapshot after slow verification. An existing row is never replaced.
  const {exact,hex}=inboundHashKeys(hash);
  // Keep the previously verified spelling and bind the lookup keys once. Never
  // derive trusted aliases from a later or browser-provided representation.
  const binding=JSON.stringify({review,payout:p.payoutId,paidAt:tx.utime,exact,hex});
  const aliases=[JSON.stringify(exact),JSON.stringify(hex)];
  const snapshot=`FROM presale_orders o JOIN presale_payouts p ON p.order_id=o.order_id
    JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash AND i.order_id=o.order_id
    ${legacy?reviewJoin:''}
    WHERE o.order_id=? AND o.direct_entry=0 AND o.status='COMPLETED' AND o.refund_ton_nano='0'
      AND o.last_error IS NULL AND o.checkout_quote_json=? AND o.wallet_key=? AND o.wallet_address=o.wallet_key
      AND o.memo=? AND o.created_at=? AND o.expires_at=? AND o.sku_id=?
      AND o.ton_nano=? AND o.open_mode=?
      AND i.tx_hash=? AND i.memo=o.memo AND i.decision='CONFIRM' AND i.sender=? AND i.to_address=?
      ${legacy?'AND '+reviewBytes+'=?':''}
      AND i.value_nano=? AND i.created_at=? AND p.payout_id=? AND p.kind='A9' AND p.status='CONFIRMED'
      AND p.ambiguous=0 AND p.last_error IS NULL AND p.inbound_tx_hash=i.tx_hash AND p.recipient=o.wallet_key
      AND EXISTS (SELECT 1 FROM direct_order_rewards a WHERE a.order_id=o.order_id AND a.amount=p.amount)
      AND p.amount=? AND p.query_id=? AND p.tx_hash=? AND o.payout_tx_hash=?
      AND (SELECT count(*) FROM presale_payouts WHERE order_id=o.order_id)=1
      AND (SELECT count(*) FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)=1
      AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE tx_hash<>i.tx_hash AND ${duplicate('tx_hash')})
      AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE payout_id IS NOT p.payout_id AND ${duplicate('inbound_tx_hash')})
      AND ${directSchemaCheck}`;
  const args=[id,o.checkoutQuoteJson,o.walletKey,o.memo,o.createdAt,o.expiresAt,o.skuId,q.principalNano,o.openMode,o.inboundTxHash,
    ...(legacy?[o.walletKey.toUpperCase(),target.toUpperCase(),review]:[o.walletKey,target]),
    q.payTonNano,tx.utime,p.payoutId,p.amount,p.queryId,p.txHash,o.payoutTxHash,...aliases,...aliases,directManifest];
  const out=await db.batch([
    db.prepare(`INSERT INTO direct_receipts(order_id,inbound,debit,credit,message,query_id,recipient,amount,quote,legacy_binding)
      SELECT o.order_id,i.tx_hash,p.tx_hash,o.payout_tx_hash,?,p.query_id,p.recipient,p.amount,o.checkout_quote_json,?
      ${snapshot} ON CONFLICT(order_id) DO NOTHING`).bind(r.messageHash,binding,...args),
    db.prepare(`SELECT 1 AS ok ${snapshot} AND EXISTS (SELECT 1 FROM direct_receipts x
      WHERE x.order_id=o.order_id AND x.quote=o.checkout_quote_json AND x.message=? AND x.inbound=i.tx_hash
        AND x.debit=p.tx_hash AND x.credit=o.payout_tx_hash AND x.query_id=p.query_id
        AND x.recipient=p.recipient AND x.amount=p.amount AND x.legacy_binding IS ?)`).bind(...args,r.messageHash,binding)
  ]);
  return out[1].results?.[0]?.ok===1;
}

// Offline rehearsal before the first direct order. Never infer ownership from
// non-equality. All comparisons below use CRC-verified mainnet basechain keys.
export async function normalizeHistory(db,{verifyOnly=false}={}){
  const fields=['order_id','direct_entry','wallet_key','wallet_address','sku_id','open_mode','a9_amount_raw',
    'memo','created_at','expires_at','ton_nano','checkout_quote_json','inbound_tx_hash','payout_tx_hash','status'];
  const snapshot=`SELECT o.order_id,json_object(${fields.map(f=>"'"+f+"',o."+f).join(',')},
    'payer',(SELECT sender FROM presale_inbound_txs WHERE tx_hash=o.inbound_tx_hash AND order_id=o.order_id),
    'buyer',(SELECT recipient FROM presale_payouts WHERE order_id=o.order_id AND kind='A9')) evidence
    FROM presale_orders o`;
  const identity=row=>{
    const key=keyOf(row.wallet_address);
    const q=readCheckoutQuote({direct:row.direct_entry===1,walletKey:key,orderId:row.order_id,skuId:row.sku_id,
      openMode:row.open_mode,a9AmountRaw:row.a9_amount_raw,memo:row.memo,createdAt:row.created_at,
      expiresAt:row.expires_at,tonNano:row.ton_nano,checkoutQuoteJson:row.checkout_quote_json});
    if(!key || q?.network!=='mainnet' || (row.wallet_key!==null && keyOf(row.wallet_key)!==key)
       || (row.inbound_tx_hash!==null && keyOf(row.payer)!==key)
       || (row.buyer!==null && keyOf(row.buyer)!==key)
       || (row.direct_entry && (row.wallet_key!==key || row.wallet_address!==key)))
      throw Error('UNVERIFIED_HISTORY');
    return key;
  };
  // Staging never writes to payment tables. A concurrent pass may invalidate
  // this pass, but its evidence cannot authorize it. Never resume by offset.
  const passId=crypto.randomUUID();
  const start=await db.prepare(`SELECT count(*) n,(SELECT epoch FROM direct_control WHERE id=1) epoch
    FROM presale_orders`).first();
  const guard=()=>db.prepare(`INSERT INTO direct_history_assert SELECT 0 WHERE
    (SELECT epoch FROM direct_control WHERE id=1) IS NOT ? OR NOT (${directSchemaCheck})`)
    .bind(start.epoch,directManifest);
  async function pass(mode){
    let cursor=null,seen=0,changes=0;
    for(;;){
      const query=db.prepare(snapshot+(cursor===null?'':' WHERE o.order_id>?')+' ORDER BY o.order_id LIMIT 128');
      const rows=(await (cursor===null?query:query.bind(cursor)).all()).results;
      if(!rows.length)break;
      const updates=[];
      for(const {order_id:id,evidence} of rows){
        if(typeof id!=='string'||!id||id.includes('\0')||typeof evidence!=='string')throw Error('UNVERIFIED_HISTORY');
        const row=JSON.parse(evidence),key=identity(row);
        if(row.wallet_address===key && row.wallet_key===key)continue;
        changes++;
        if(mode==='write')updates.push([
          db.prepare(`UPDATE presale_orders SET wallet_key=?,wallet_address=?
            WHERE order_id=? AND direct_entry=0 AND (${snapshot.replace('o.order_id,json_object','json_object')} WHERE o.order_id=?)=?`)
            .bind(key,key,id,id,evidence),
          db.prepare('INSERT INTO direct_history_assert SELECT 0 WHERE changes()<>1')
        ]);
      }
      if(mode==='stage'){
        if(changes)throw Error('HISTORY_BACKFILL_REQUIRED');
        await db.prepare(`INSERT INTO direct_history_check(order_id,pass_id,evidence)
          SELECT json_extract(value,'$.order_id'),?,json_extract(value,'$.evidence') FROM json_each(?) WHERE 1
          ON CONFLICT(order_id) DO UPDATE SET pass_id=excluded.pass_id,evidence=excluded.evidence`)
          .bind(passId,JSON.stringify(rows.map(({order_id,evidence})=>({order_id,evidence})))).run();
      }
      for(let i=0;i<updates.length;i+=30)await db.batch([guard(),...updates.slice(i,i+30).flat()]);
      seen+=rows.length;
      cursor=rows.at(-1).order_id;
      if(seen>start.n)throw Error('UNVERIFIED_HISTORY');
      if(rows.length<128)break;
    }
    if(seen!==start.n)throw Error('UNVERIFIED_HISTORY');
    return changes;
  }
  if(verifyOnly){
    await pass('stage');
    return [guard(),db.prepare(`INSERT INTO direct_history_assert SELECT 0
      WHERE EXISTS (SELECT 1 FROM direct_legacy_window) AND (SELECT count(*) FROM direct_legacy_clear)<>2`),
      db.prepare(`INSERT INTO direct_history_assert SELECT 0 WHERE
      (SELECT COUNT(*) FROM presale_orders)<>? OR ${invalidLegacy} OR EXISTS(
        SELECT 1 FROM (${snapshot}) x LEFT JOIN direct_history_check c ON c.order_id=x.order_id
        WHERE c.pass_id IS NOT ? OR c.evidence IS NOT x.evidence)`).bind(start.n,passId)];
  }
  const pending=await pass('read');
  if(pending && (await pass('write')!==pending || await pass('read')!==0))throw Error('UNVERIFIED_HISTORY');
  await guard().run();
  return pending;
}
