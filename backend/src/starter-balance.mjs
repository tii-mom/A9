// A9 wallet settlement. The authenticated wallet pays on chain. The D1 mirror is
// replaced at each decision, never added to holdings or treated as a signer.
import {QuestCardError} from './quest-card-engine.mjs';
import {canTrade} from './season.mjs';
import {businessNetwork} from './v175/business.mjs';

const pending = () => new QuestCardError('BALANCE_PENDING', '可用余额待核对，请稍后重试', 409);
const walletKey = /^0:[0-9a-f]{64}$/;

// A prepared payment can already have left the wallet. Until reconciliation,
// neither subtract it twice nor overwrite the pre-payment snapshot needed for
// fulfillment. Unpaid locks do not reserve the 100 A9 threshold.
const settled = `
  EXISTS (SELECT 1 FROM p0_market WHERE id=1 AND active=1)
  AND EXISTS (SELECT 1 FROM business_profile WHERE id=1 AND network='mainnet' AND starter_limit IN (0,100))
  AND EXISTS (SELECT 1 FROM p3_scope WHERE id=1 AND (enabled=0 OR (domain='t9.lat' AND room>0)))
  AND NOT EXISTS (SELECT 1 FROM p0_receipts r WHERE r.wallet=b.wallet AND
    (r.kind<>'starter' OR NOT EXISTS(SELECT 1 FROM t9_starters t WHERE t.ref=r.ref
       AND t.domain='t9.lat' AND t.wallet=r.wallet AND t.receipt=r.receipt
       AND r.account=r.wallet AND r.amount='100000000000' AND r.card IS NULL
       AND r.scope=t.room AND r.club=t.club AND r.round=t.round)))
  AND NOT EXISTS (SELECT 1 FROM p1_deferred_credit WHERE wallet=b.wallet AND posted=0)
  AND NOT EXISTS (SELECT 1 FROM quest_card_stake_intents WHERE wallet_key=b.wallet
      AND status IN ('PENDING','REVIEW') AND signing_prepared_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM quest_card_paid_intents WHERE wallet_key=b.wallet
      AND cancelled_at IS NULL AND output_card_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM quest_card_listings l JOIN quest_cards c USING(card_id)
      WHERE l.status='LOCKED' AND (l.payment_submitted=1 OR l.reconcile_status IS NOT NULL)
      AND (l.buyer_wallet_key=b.wallet OR (l.seller_wallet_key=b.wallet AND c.source_kind='NEWBIE_FREE')))`;

async function checkpoint(db, readWallet, wallet) {
  if (!walletKey.test(wallet)) throw pending();
  // Bootstrapping at zero also runs the existing verified deferred-credit trigger.
  await db.prepare(`INSERT INTO p0_balances(account,wallet,available)
    SELECT ?,?,'0' WHERE EXISTS (SELECT 1 FROM p0_market WHERE id=1 AND active=1)
    AND NOT EXISTS (SELECT 1 FROM p0_balances WHERE wallet=?)
    AND NOT EXISTS (SELECT 1 FROM p0_fills WHERE buyer=? OR seller=?)
    AND NOT EXISTS (SELECT 1 FROM p0_box_credits WHERE account=?)
    AND NOT EXISTS (SELECT 1 FROM p0_receipts WHERE wallet=?)
    ON CONFLICT DO NOTHING`).bind(...Array(7).fill(wallet)).run();
  const prior = await db.prepare(`SELECT c.*,b.available FROM balance_checkpoint c JOIN p0_balances b USING(wallet)
    WHERE b.wallet=? AND b.account=b.wallet AND ${settled}`).bind(wallet).first();
  if (!prior) throw pending();
  const {amount, lt, at} = await readWallet(wallet);
  let head = lt;
  if (typeof amount !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(amount) || BigInt(amount)>9223372036854775807n ||
      typeof lt !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(lt) || (lt==='0' && amount!=='0') ||
      !Number.isSafeInteger(at) || at < prior.as_of) throw pending();
  if (prior.source_receipt) {
    const last = JSON.parse(prior.source_receipt);
    if (last.source !== 'A9_WALLET_V1' || last.wallet !== wallet) throw pending();
    // A verified zero can only suspend trading. Preserve the previous LT
    // floor so a subsequent stale positive observation cannot revive it.
    if (amount==='0' && lt==='0') head=last.lt;
    else if (BigInt(lt)<BigInt(last.lt) ||
        (lt===last.lt && (amount!==prior.source_amount || amount!==prior.available))) throw pending();
  }
  const receipt = JSON.stringify({source:'A9_WALLET_V1',lt:head,at,amount,wallet,nonce:crypto.randomUUID()});
  const result = await db.prepare(`UPDATE balance_checkpoint
    SET source_seq=source_seq+1,as_of=?,source_amount=?,source_receipt=?
    WHERE wallet=? AND revision=? AND ? BETWEEN unixepoch()-30 AND unixepoch()+3
    AND EXISTS (SELECT 1 FROM p0_balances b WHERE b.wallet=balance_checkpoint.wallet AND ${settled}) RETURNING source_receipt`)
    .bind(at,amount,receipt,wallet,prior.revision,at).first();
  if (result?.source_receipt!==receipt) throw pending();
  return {wallet,amount,receipt};
}

// Bind the exact snapshots to the market mutation. This runs in its D1
// transaction, including the payment-prepare transition, after any RPC waits.
export function starterGuard() {
  return `EXISTS (SELECT 1 FROM balance_checkpoint c JOIN p0_balances b USING(wallet)
    WHERE b.wallet=? AND b.account=b.wallet AND c.source_receipt=? AND c.source_amount=b.available
      AND c.as_of BETWEEN unixepoch()-30 AND unixepoch()+3 AND ${settled})`;
}

export async function starterSnapshot(db,env,tc,wallet){
  if (env.A9_STARTER_BALANCE!=='wallet-v1'||businessNetwork(env)!=='mainnet'||env.A9_PROTOCOL_VERSION!=='v17.5'||
      env.A9_LEDGER||env.A9_BOOK_VERIFY_KEY||!env.A9_JETTON_MASTER_ADDRESS) throw pending();
  return checkpoint(db,w=>tc.fetchStarterBalance(env.A9_JETTON_MASTER_ADDRESS,w),wallet);
}

export function walletMarket(env, tc) {
  if (env.A9_STARTER_BALANCE !== 'wallet-v1') return null;
  return async function check(db, cardId, seller, buyer=null, ask=null) {
    const card = await db.prepare('SELECT source_kind,tier FROM quest_cards WHERE card_id=?').bind(cardId).first();
    if (card?.source_kind!=='NEWBIE_FREE') return [];
    if (card.tier!=='T1' || businessNetwork(env)!=='mainnet' || env.A9_PROTOCOL_VERSION!=='v17.5' ||
        !['0','1'].includes(env.A9_T9_INTAKE) || env.A9_LEDGER || env.A9_BOOK_VERIFY_KEY || !env.A9_JETTON_MASTER_ADDRESS ||
        !tc || !seller || buyer===seller) throw pending();
    const read = wallet => tc.fetchStarterBalance(env.A9_JETTON_MASTER_ADDRESS,wallet);
    const results = await Promise.allSettled((buyer ? [seller,buyer] : [seller]).map(w=>checkpoint(db,read,w)));
    if (results.some(r=>r.status!=='fulfilled')) throw pending();
    const checks = results.map(r=>r.value);
    if (checks.some(c=>!canTrade(c.amount)))
      throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
    if (buyer && BigInt(checks[1].amount)<BigInt(ask))
      throw new QuestCardError('INSUFFICIENT_A9','A9 可用余额不足以支付卡价',409);
    return checks;
  };
}
