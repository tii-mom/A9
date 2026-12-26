// One-time offline recovery. No route, signer, RPC, bindings or Runner entry.
// Re-read both public sources, raw transactions and fixed masterchain states
// before calling. The pinned public transcript excludes the private ledger.
import {createHash} from 'node:crypto';
import {D1PresaleRepo} from '../../src/d1-presale-repo.mjs';
import {fullChainHash} from '../../src/presale-hotwallet.mjs';
import {parseTonAddress,normalizeTonAddress} from '../../src/ton-address.mjs';
import {readCheckoutQuote} from '../../src/presale-checkout-quote.mjs';
import {CHEST_MALL_CATALOG,CHEST_REFUND_GAS_NANO} from '../../src/chest-engine.mjs';
import {normalizeHistory} from './direct-history.mjs';

const pin='c8b801b0b4647fe5790188bb3282949092ad5daf306f585e9b6ebecafbc86fcc';
const zero='0'.repeat(64);
const must=ok=>{if(!ok)throw Error('UNVERIFIED_LEGACY_WINDOW');};
const key=a=>parseTonAddress(a)?.workchain===0&&!parseTonAddress(a).testOnly?normalizeTonAddress(a):null;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const hex=h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h)&&h!==zero;

// Pure decision used also by synthetic tests. It has no database capability.
export function verifyInterval({start,finish,accounts},orders,{sale,hot,master,height}){
  must([sale,hot,master].every(a=>a&&a===key(a))&&new Set([sale,hot,master]).size===3);
  must([height,start.seq,finish.seq,start.time,finish.time].every(n=>Number.isSafeInteger(n)&&n>0));
  must(start.seq<finish.seq&&finish.seq+50<=height&&start.time<finish.time);
  const roots=[start.root,start.file,finish.root,finish.file];
  must(roots.every(hex)&&new Set(roots).size===4);
  must(accounts.length===2&&orders.length===4&&new Set(orders.map(o=>o.orderId)).size===4);
  const buyer=orders[0].walletKey,seen=new Set(),paid=new Set(),expired=[];
  must(buyer&&key(buyer)===buyer);
  let end=finish.time;
  for(const [i,a] of accounts.entries()){
    must(a.address===[sale,hot][i]&&a.rows.length>0&&a.rows.length<100);
    for(const [t,b] of [[a.fromTime,start.time],[a.toTime,finish.time]])must(Number.isSafeInteger(t)&&t<=b&&t>=b-5);
    end=Math.min(end,a.toTime);
    let hash=a.hash,lt=a.lt,time=a.toTime,block=finish.seq;
    for(const r of a.rows){
      must(hex(hash)&&hash===r.hash&&!seen.has(hash)&&lt===r.lt&&/^[1-9][0-9]*$/.test(lt));
      must(/^(0|[1-9][0-9]*)$/.test(r.prior)&&BigInt(lt)>BigInt(r.prior));
      must(Number.isSafeInteger(r.block)&&start.seq<r.block&&r.block<=block);
      must(Number.isSafeInteger(r.time)&&start.time<r.time&&r.time<=time);
      seen.add(hash);
      // A transfer predating every order cannot be a payment of these
      // orders. A matching memo or purchase comment is never exempt.
      if((r.sender===buyer&&r.time>=Math.min(...orders.map(o=>o.createdAt)))||orders.some(o=>o.memo===r.text)||r.text?.startsWith('buy:')){
        const o=orders.find(x=>x.memo===r.text);
        must(o?.status==='COMPLETED'&&a.address===sale&&r.sender===buyer&&r.hash===fullChainHash(o.inboundTxHash));
        must(!paid.has(r.text)&&r.amount===readCheckoutQuote(o)?.payTonNano&&o.createdAt<=r.time&&r.time<=o.expiresAt);
        paid.add(r.text);
      }
      hash=r.prev;lt=r.prior;time=r.time;block=r.block;
    }
    must(hash===zero&&lt==='0');
  }
  for(const o of orders){
    const q=readCheckoutQuote(o),sku=CHEST_MALL_CATALOG[o.skuId];
    must(o.direct===false&&o.walletAddress===buyer&&o.walletKey===buyer&&o.memo==='buy:'+o.orderId);
    must(q?.network==='mainnet'&&q.version===2&&JSON.stringify(q)===o.checkoutQuoteJson&&q.expiresAt===o.expiresAt);
    must(key(q.payTo)===sale&&key(q.jettonMasterAddress)===master&&sku&&q.payTonNano===sku.totalPayNano);
    must(q.baseA9Raw===sku.baseA9Raw&&q.principalNano===sku.priceNano&&q.deliveryFeeNano===sku.deliveryFeeNano&&q.refundFeeNano===CHEST_REFUND_GAS_NANO);
    must(Number.isSafeInteger(o.createdAt)&&start.time<o.createdAt&&o.createdAt<o.expiresAt&&o.expiresAt+3600<end);
    if(o.status==='EXPIRED'){
      must(!o.inboundTxHash&&!o.payoutTxHash&&!paid.has(o.memo));
      expired.push(o.orderId);
    }else must(o.status==='COMPLETED'&&paid.has(o.memo));
  }
  must(paid.size===2&&expired.length===2);
  return {ids:expired.sort(),from:start.time,to:end};
}

export async function restoreWindow(db,transcript,config){
  // No caller-provided digest, skip switch or alternate evidence authority.
  const data=JSON.parse(JSON.stringify(transcript));
  must(digest(data)===pin);
  const repo=new D1PresaleRepo({db});
  const ids=(await db.prepare('SELECT order_id FROM presale_orders ORDER BY order_id LIMIT 5').all()).results;
  must(ids.length===4);
  const orders=await Promise.all(ids.map(x=>repo.getOrder(x.order_id)));
  const {ids:[a,b],from,to}=verifyInterval(data,orders,config);
  const cursors=(await db.prepare('SELECT wallet_address,last_lt,last_hash FROM chain_scan_cursors ORDER BY wallet_address LIMIT 3').all()).results;
  must(cursors.length===2&&data.accounts.every(x=>cursors.some(c=>c.wallet_address===x.address&&c.last_lt===x.lt&&fullChainHash(c.last_hash)===x.hash)));
  const anchors=JSON.stringify({digest:pin,start:data.start,finish:data.finish});
  const assertions=await normalizeHistory(db,{verifyOnly:true});
  const veto=(sql,...args)=>{
    const stmt=db.prepare('INSERT INTO direct_history_assert SELECT 0 WHERE '+sql);
    return args.length?stmt.bind(...args):stmt;
  };
  await db.batch([...assertions,
    veto(`NOT EXISTS (SELECT 1 FROM direct_control WHERE id=1 AND epoch=0 AND enabled=0)
      OR (SELECT count(*) FROM chain_scan_cursors)<>2 OR (SELECT count(*) FROM presale_orders)<>4
      OR (SELECT count(*) FROM direct_receipts WHERE legacy_binding IS NOT NULL)<>2
      OR EXISTS (SELECT 1 FROM presale_payouts WHERE status<>'CONFIRMED' OR ambiguous<>0 OR last_error IS NOT NULL)
      OR (SELECT count(*) FROM presale_inbound_txs WHERE decision IN ('CONFIRM','REFUND'))<>2`),
    ...cursors.map(c=>veto('NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address=? AND last_lt=? AND last_hash=?)',
      c.wallet_address,c.last_lt,c.last_hash)),
    ...orders.map(o=>veto(`NOT EXISTS (SELECT 1 FROM presale_orders WHERE order_id=? AND checkout_quote_json=? AND status=?
      AND inbound_tx_hash IS ? AND payout_tx_hash IS ? AND wallet_address=? AND wallet_key=?)`,
      o.orderId,o.checkoutQuoteJson,o.status,o.inboundTxHash,o.payoutTxHash,o.walletKey,o.walletKey)),
    db.prepare('INSERT INTO direct_legacy_window VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').bind(a,b,from,to,anchors),
    veto(`(SELECT count(*) FROM direct_legacy_clear)<>2 OR NOT EXISTS (SELECT 1 FROM direct_legacy_window
      WHERE id=1 AND first_id=? AND second_id=? AND from_sec=? AND to_sec=? AND anchors=?)`,a,b,from,to,anchors)
  ]);
  return true;
}
