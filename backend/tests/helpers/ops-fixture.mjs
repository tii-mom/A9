import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { CHEST_MALL_CATALOG } from '../../src/chest-engine.mjs';
import { computeRefundReserve } from '../../src/refund-reserve.mjs';
import { makeCheckoutQuote } from '../../src/presale-checkout-quote.mjs';

export const now = Date.parse('2026-12-22T12:00:00+08:00') / 1000;
export const midnight = now - 43200;
const wallet = digit => '0:' + digit.repeat(64);
export const env = { A9_NETWORK: 'mainnet', A9_PRESALE_HOT_WALLET_ADDRESS: wallet('b'),
  A9_TEAM_WALLET_ADDRESS: wallet('c'), A9_JETTON_MASTER_ADDRESS: wallet('a') };

export function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t?.after(() => sql.close());
  for (const file of ['0001_a9_v175_bootstrap', '0002_presale_inbound_to_address',
    '0003_auth_session_tg_user_id', '0004_presale_gram_and_card_a9_reserves']) {
    sql.exec(readFileSync(new URL(`../../db/release/${file}.sql`, import.meta.url), 'utf8'));
  }
  const run = (q, ...args) => sql.prepare(q).run(...args);
  const calls = [];
  const db = {
    prepare(q) {
      const statement = sql.prepare(q);
      let args = [];
      const record = () => calls.push(q);
      const params = () => /\?\d/.test(q) ? [Object.fromEntries(args.map((v,i) => ['?' + (i+1),v]))] : args;
      return {
        bind(...values) { args = values; return this; },
        async first() { record(); return statement.get(...params()) ?? null; },
        async all() { record(); return { success: true, results: statement.all(...params()) }; },
        async run() { record(); return { success: true, meta: statement.run(...params()) }; },
      };
    },
    async batch(stmts) { return Promise.all(stmts.map(s => s.all())); },
  };
  function heartbeat({ at = now, id = 'offline', pending = '0', hot = '2000000000', change } = {}) {
    const reserve = computeRefundReserve({ obligations: {
      pendingRefundNano: pending, inFlightRefundNano: '0', pendingRefundCount: pending === '0' ? 0 : 1,
      inFlightRefundCount: 0, pendingOrderCount: 0, inFlightOrderCount: 0,
    }, hotGramNano: hot, env });
    const presale = { ok: reserve.gateOk, network: env.A9_NETWORK, fetchedAt: at,
      walletAddress: env.A9_PRESALE_HOT_WALLET_ADDRESS, jettonMaster: env.A9_JETTON_MASTER_ADDRESS,
      a9Raw: '4000000000000000', reservedA9Raw: '0', a9AvailableRaw: '4000000000000000',
      gramNano: hot, reservedGramNano: reserve.requiredTotalGramNano, gramAvailableNano: reserve.availableAfterReserveGramNano,
      reserve, refundReserveOk: reserve.gateOk, refundReserveStatus: reserve.status };
    change?.(presale);
    run('INSERT OR REPLACE INTO runner_heartbeats VALUES (?,?,?,?,?)', id, 'payout_daemon', env.A9_NETWORK, at,
      JSON.stringify({ status: 'ok', executeLive: true, inventory: { presale } }));
  }
  function order(id, { buyer='buyer', sku='chest_bronze', at=now-1, status='COMPLETED', refund, paid=false,
    payTo=env.A9_TEAM_WALLET_ADDRESS, omitQuote=false } = {}) {
    const item = CHEST_MALL_CATALOG[sku];
    const memo = 'buy:' + id;
    const quote = makeCheckoutQuote({ orderId: id, walletKey: buyer, skuId: sku, openMode: 'INSTANT',
      a9AmountRaw: item.baseA9Raw, memo, createdAt: at-2, expiresAt: at+900, tonNano: item.priceNano },
    { network: env.A9_NETWORK, jettonMasterAddress: env.A9_JETTON_MASTER_ADDRESS,
      saleWalletAddress: payTo, deliveryFeeNano: BigInt(item.deliveryFeeNano),
      refundFeeNano: 30000000n, userFaultFeeNano: null });
    const inbound = status === 'PENDING_PAYMENT' ? null : 'in-' + id;
    const completed = status === 'COMPLETED';
    run(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,
      inbound_tx_hash,payout_tx_hash,refund_ton_nano,created_at,updated_at,sku_id,expires_at,checkout_quote_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, buyer, buyer, item.priceNano, item.baseA9Raw, memo,
    status, inbound, completed ? 'credit-'+id : null, refund ?? '0', at-2, at, sku, at+900, omitQuote ? null : quote);
    if (inbound) run(`INSERT INTO presale_inbound_txs(tx_hash,order_id,value_nano,memo,decision,created_at,to_address)
      VALUES(?,?,?,?,?,?,?)`, inbound, id, JSON.parse(quote).payTonNano, memo,
    status.startsWith('REFUND') ? 'REFUND' : 'CONFIRM', at-1, env.A9_TEAM_WALLET_ADDRESS);
    function payout(kind, amount, confirmed) {
      run(`INSERT INTO presale_payouts(payout_id,order_id,inbound_tx_hash,kind,recipient,amount,status,tx_hash,created_at,updated_at,query_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,1)`, kind+id, id, inbound, kind, buyer, amount, confirmed ? 'CONFIRMED' : 'SENT',
      confirmed ? kind+'-debit-'+id : null, at-1, at);
    }
    if (completed) payout('A9',item.baseA9Raw,true);
    if (refund) payout('REFUND',refund,paid);
  }
  return { sql, run, db, calls, heartbeat, order };
}
