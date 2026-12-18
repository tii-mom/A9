// Synthetic, in-memory receipts only. The transport fails on any unmocked read.
import assert from 'node:assert/strict';
import { TonCenterClient } from '../../src/toncenter.mjs';
import { addressKey } from '../../src/ton-address.mjs';
import { cellFromBits, serializeBoc } from '../../src/ton-cell.mjs';
import { D1QuestCardEngine } from '../../src/d1-quest-card-store.mjs';
import { createTonCenterV17ChainReader } from '../../src/v17-finality-verifier.mjs';
import { createSqliteD1, MIGRATIONS } from './test-env.mjs';

export const controller = 'EQDzru935Cka4LC7dmDF4BKXsljlyLGjjf7GlXubHEgv0zPO';
const pack = async fields => serializeBoc(cellFromBits(
  fields.map(([v, bits]) => BigInt(v).toString(2).padStart(bits,'0')).join('')
));

export async function mainnetFixture() {
  const db = createSqliteD1(MIGRATIONS);
  const user = '0:' + '33'.repeat(32), referrer = '0:' + '11'.repeat(32);
  const stake = '10000000000000', reward = '20000000000000', roundId = 1, nowSec = 1700130100;
  const questCardEngine = new D1QuestCardEngine({ db });
  const card = await questCardEngine.mintCard({ userId: user, walletAddress: user, tier: 'T3' }, 1700000000);
  await db.prepare("UPDATE quest_cards SET status='CONSUMED',locked_round_id=1 WHERE card_id=?").bind(card.cardId).run();
  const ticketHash = 'ab'.repeat(32);
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id, round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count, highest_tier,
     total_face_raw, stake_tx_hash, card_verified, status, signing_prepared_at, created_at, updated_at)
    VALUES ('qsi_000000000123',1,?,?,?,?,1,'T3',?,?,1,'VERIFIED',1700000000,1700000000,1700000100)`)
    .bind(user,user,user,JSON.stringify([card.cardId]),stake,ticketHash).run();
  await db.prepare("INSERT INTO quest_card_used_tx_hashes VALUES (?,'STAKE_VERIFY','qsi_000000000123',1700000100)").bind(ticketHash).run();
  const client = new TonCenterClient({apiBase:'https://toncenter.com/api/v2', fetchImpl: () => assert.fail('unexpected transport')});
  const round = {status:2, stakeOpenAt:1700000000, stakeCloseAt:1700086400, settledAt:1700130000,
    totalStakeRaw:stake, rewardBudgetRaw:reward, qualifiedCandles:9, candleHash:'0x'+'de'.repeat(32)};
  const addr = [[2,2],[0,1],[0,8],[BigInt('0x'+user.slice(2)),256]];
  const tx = (hash,lt,now,body) => ({hash,lt,now,account:controller,mc_block_seqno:100,
    finality:'finalized',emulated:false,
    description:{aborted:false,compute_ph:{success:true,exit_code:0},action:{success:true,result_code:0}},
    out_msgs:[{destination:null,message_content:{body}}]});
  const transactions = [
    tx('cc'.repeat(32),'2000',round.settledAt,await pack([[0x52540102,32],[1,32],[2,8],[9,8],
      [round.candleHash,256],[stake,128],[reward,128],[0,128],[0,128],[0,128]])),
    {...tx('dd'.repeat(32),'1000',1700000100,await pack([[0x52540103,32],[1,32],...addr,[stake,128],[1,1]])),
      in_msg:{bounced:false,message_content:{body:await pack([[0x7362d09c,32],[0x123,64],[6,4],[stake,48],...addr])}}},
  ];
  client.fetchRound = async (rc,id,opts) => {
    assert.equal(addressKey(rc),addressKey(controller));assert.equal(id,roundId);assert.equal(opts.strictV17,true);
    return round;
  };
  client.fetchUserTicket = async (rc,owner,id,opts) => {
    assert.equal(opts.strictV17,true);
    return {rc,owner,roundId:id,amountRaw:stake,earlyAmountRaw:stake,lateAmountRaw:'0',exited:false};
  };
  const direct = {ok:true,result:{
    init:{workchain:-1,root_hash:'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk='},
    last:{workchain:-1,seqno:102},
  }};
  const indexed = {last:{workchain:-1,global_id:-239,seqno:100}};
  client._request = async path => {
    assert.equal(path,'/getMasterchainInfo');
    return direct;
  };
  client._requestV3 = async path => {
    if (path === '/masterchainInfo') return indexed;
    assert.ok(path.startsWith('/transactions?'));
    return {transactions};
  };
  const chainReader = createTonCenterV17ChainReader({tonCenter:client});
  return {db,questCardEngine,roundId,nowSec,referrer,user,chainReader, client, round, transactions, direct, indexed};
}

const hex = (n, width = 64) => n.toString(16).padStart(width, '0');

// One consumed T3 per owner, either shared or independent referrers. Use deterministic
// consumed card IDs so the full pre-change review hash is reproducible.
export async function makeMainnetRound(count, action = 'stake-referral', { distinctReferrers = false } = {}) {
  assert.ok(Number.isSafeInteger(count) && count > 0);
  const f = await mainnetFixture();
  const { db, questCardEngine, round, transactions } = f;
  const top = Math.max(count + 1, 1000);
  transactions[0].lt = String(top + 1000);
  transactions[1].lt = String(top);
  const stake = BigInt(round.totalStakeRaw);
  round.totalStakeRaw = String(stake * BigInt(count));
  transactions[0].out_msgs[0].message_content.body = await pack([
    [0x52540102,32], [1,32], [2,8], [9,8], [round.candleHash,256], [round.totalStakeRaw,128],
    [round.rewardBudgetRaw,128], [0,128], [0,128], [0,128],
  ]);
  for (let i = 0; i < count; i++) {
    const query = 0x123 + i, id = 'qsi_' + hex(query, 12);
    const user = '0:' + hex(i), ticketHash = hex(65536 + i), cardId = 'qc_' + hex(i, 12);
    const cards = JSON.stringify([cardId]);
    const inviter = distinctReferrers ? '0:' + hex(1_000_000 + i) : f.referrer;
    await db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(i ? user : f.user, inviter, 1699999999).run();
    if (!i) {
      await db.prepare('UPDATE quest_cards SET card_id=?').bind(cardId).run();
      await db.prepare('UPDATE quest_card_stake_intents SET card_ids_json=?').bind(cards).run();
      continue;
    }
    const card = await questCardEngine.mintCard({ userId:user, walletAddress:user, tier:'T3' }, 1700000000);
    await db.prepare("UPDATE quest_cards SET card_id=?,status='CONSUMED',locked_round_id=1 WHERE card_id=?")
      .bind(cardId,card.cardId).run();
    await db.prepare(`INSERT INTO quest_card_stake_intents
      (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,
       total_face_raw,stake_tx_hash,card_verified,status,signing_prepared_at,created_at,updated_at)
      VALUES (?,1,?,?,?,?,1,'T3',?,?,1,'VERIFIED',1700000000,1700000000,1700000100)`)
      .bind(id,user,user,user,cards,String(stake),ticketHash).run();
    await db.prepare("INSERT INTO quest_card_used_tx_hashes VALUES (?,'STAKE_VERIFY',?,1700000100)")
      .bind(ticketHash,id).run();
    const tx = structuredClone(transactions[1]), addr = [[2,2],[0,1],[0,8],[i,256]];
    tx.hash = hex(131072 + i);
    tx.lt = String(top - i);
    tx.out_msgs[0].message_content.body = await pack([[0x52540103,32],[1,32],...addr,[stake,128],[1,1]]);
    tx.in_msg.message_content.body = await pack([[0x7362d09c,32],[query,64],[6,4],[stake,48],...addr]);
    transactions.push(tx);
  }
  // Toncenter pages are newest first with an inclusive end_lt.
  const request = f.client._requestV3;
  f.client._requestV3 = async path => {
    if (!path.startsWith('/transactions?')) return request(path);
    const params = new URLSearchParams(path.split('?')[1]);
    const end = Number(params.get('end_lt') ?? Infinity);
    return { transactions: transactions.filter(tx => Number(tx.lt) <= end).slice(0, Number(params.get('limit'))) };
  };
  return { ...f, action, verifyBeforeWrite:async () => {}, audit:{
    operatorId:'probe-op', scope:'admin:write', jti:'probe-session',
    approvalId:'probe-review', reviewerKeyIds:['probe-a','probe-b'],
  } };
}
