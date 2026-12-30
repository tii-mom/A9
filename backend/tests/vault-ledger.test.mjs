import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { readVaultActivity } from '../src/vault-activity.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { createMiniflareD1, createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const owner = '0:' + 'ab'.repeat(32), other = '0:' + 'cd'.repeat(32);
const friendly = addressAliases(owner)[1];
const args = { walletKey: owner, accountId: owner, ledger: true };
const withOwner = (db, options = {}) => readVaultActivity(db, { ...args, ...options });
const money = (asset, direction, raw) => ({ asset, direction, raw });
const insert = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
const privateOrder = (db, id, key, status, at, address = owner) =>
  insert(db, `INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,memo,ton_nano,a9_amount_raw,status,created_at,updated_at,inbound_tx_hash,payout_tx_hash)
    VALUES(?,?,?,?,'900','100',?,?,?, ?,?)`, id,address,key,'secret-'+id,status,at,at,'in-'+id,'out-'+id);
const receipt = async (db, id, kind, value, amount, sender = friendly, recipient = owner) => {
  await insert(db, `INSERT INTO presale_inbound_txs (tx_hash,order_id,sender,value_nano,decision,created_at)
    VALUES(?,?,?,?,?,100)`, 'in-'+id,id,sender,value,kind==='A9'?'CONFIRM':'REFUND');
  await insert(db, `INSERT INTO presale_payouts (payout_id,order_id,inbound_tx_hash,recipient,kind,amount,query_id,status,tx_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'1','CONFIRMED',?,100,100)`, 'pay-'+id,id,'in-'+id,recipient,kind,amount,'out-'+id);
};
const listing = (db, id, seller = owner, status = 'FILLED', at = 100) => {
  const buyer = seller === owner ? other : owner;
  return insert(db, `INSERT INTO quest_card_listings
    (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,buyer_user_id,buyer_wallet_key,buyer_wallet_address,
     tier,face_value_raw,ask_a9_raw,status,created_at,updated_at,seller_net_a9_raw,team_fee_a9_raw,buy_tx_hash,fee_tx_hash)
    VALUES(?,?,?,?,?,?,?,?,'T1','1000','100',?,90,?,'96','4','market-pay','market-fee')`,
    id,'card-'+id,seller,seller,seller,buyer,buyer,buyer,status,at);
};

test('ledger route isolates sessions and keeps incoming, delivery and exact refunds in one order', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await privateOrder(db,'done',owner,'COMPLETED',110);
  await privateOrder(db,'refund',null,'REFUNDED',109,friendly);
  await privateOrder(db,'mismatch',other,'COMPLETED',108);
  await privateOrder(db,'unrelated',null,'REFUNDED',107,other);
  await privateOrder(db,'stale',owner,'PAYOUT_SENT',106);
  await privateOrder(db,'foreignProof',owner,'REFUNDED',105);
  await receipt(db,'done','A9','912','90071992547409931234567');
  await receipt(db,'refund','REFUND','770','740');
  await receipt(db,'foreignProof','REFUND','999','111',other,other);
  await insert(db, `INSERT INTO presale_payouts (payout_id,order_id,inbound_tx_hash,recipient,kind,amount,query_id,status,tx_hash,created_at,updated_at)
    VALUES('duplicate','refund','foreign',?,'REFUND','555','2','CONFIRMED','not-mine',101,101)`, other);
  await insert(db, `INSERT INTO quest_card_chest_drop_plans(order_id,slot_index,user_id,sku_id,tier,status,card_id,created_at,updated_at)
    VALUES('done',1,?,'gold','T1','MINTED','c1',1,1),('done',2,?,'gold','T1','PLANNED',NULL,1,1)`, owner,owner);
  await insert(db, `INSERT INTO user_chests(chest_id,owner_user_id,source,tier,status,order_id,opened_at,created_at,updated_at)
    VALUES('already-counted',?,'SHOP_BOOST','gold','OPENED','done',120,100,120)`,owner);
  const snapshot=db.dump();
  const token='a'.repeat(64), second='b'.repeat(64);
  const walletSessions={ get:async id=>{
    const key=id===token ? owner : id===second ? other : null;
    return key && { walletAddress:key,walletKey:key,accountId:key,network:'-3' };
  }};
  const route=createApiRouter({env:{A9_NETWORK:'testnet'},walletSessions,identityStore:{db}});
  const request=(id,query={})=>route({method:'GET',pathname:'/api/cards/activity',nowSec:200,
    query:{view:'ledger',accountId:other,walletKey:other,category:'chest',...query},
    headers:{cookie:'__Host-a9_session='+id}});
  assert.equal((await request('')).status,401);
  assert.equal((await request(token,{cursor:'bad'})).status,400);
  assert.equal((await request(token,{category:'unknown'})).status,400);
  const result=await request(token);
  assert.equal(result.status,200);
  const {items,walletKey}=result.body.data;
  assert.equal(walletKey,owner);
  assert.deepEqual(items.map(x=>x.id),['order:done','order:refund','order:stale','order:foreignProof']);
  assert.deepEqual(items[0].flows,[money('GRAM','out','912'),money('A9','in','90071992547409931234567')]);
  assert.equal(items[0].detail.cardCount,1);
  assert.deepEqual(items[1].flows,[money('GRAM','out','770'),money('GRAM','in','740')]);
  assert.deepEqual(items[2].flows,[]);
  assert.equal(items[2].detail.cardCount,null);
  assert.deepEqual(items[3].flows,[]);
  assert.equal(items[3].detail.txHash,null);
  assert.ok(!JSON.stringify(items).includes(other));
  assert.doesNotMatch(JSON.stringify(items),/secret-|not-mine|555|999/);
  assert.deepEqual((await request(second)).body.data.items.map(x=>x.id),['order:mismatch','order:unrelated']);
  assert.equal(db.dump(),snapshot);
});

test('ledger keyset pages buyer and seller amounts without cross-role fees or duplicate actions', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  for(let i=0;i<27;i++) await listing(db,String(i).padStart(2,'0'),i%2?owner:other);
  await listing(db,'a',owner,'OPEN',99);
  await listing(db,'b',other,'LOCKED',98);
  await listing(db,'c',other,'CANCELLED',97);
  await insert(db,`INSERT INTO quest_card_used_tx_hashes(tx_hash,purpose,ref_id,created_at)
    VALUES ('refund','MARKET_REFUND','c',97)`);
  await insert(db,`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('resolved','card-c','MARKET_PARTIAL_RESOLVED','admin',?,97)`,JSON.stringify({
    decision:'REFUND',agreementRef:'private',payments:[{amountRaw:'49',destination:other}],refunds:[{refundTxHash:'refund'}]
  }));
  await privateOrder(db,'tie',owner,'PENDING_PAYMENT',100);
  await insert(db,`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('tie','NEWBIE_CLAIM',?,'{"count":3}',100)`,owner);
  let cursor=null, calls=0;
  const batch=db.batch;
  db.batch=async statements=>{
    calls++;
    const result=await batch(statements);
    assert.ok(result.every(x=>x.results.length<=4));
    return result;
  };
  const rows=[];
  do {
    const page=await withOwner(db,{limit:3,cursor});
    rows.push(...page.items);
    assert.ok(rows.length<=32);
    cursor=page.nextCursor;
  } while(cursor);
  assert.equal(calls,11);
  assert.equal(rows.length,32);
  assert.equal(new Set(rows.map(x=>x.id)).size,32);
  assert.deepEqual(rows.slice(0,29).map(x=>x.id),['order:tie',...Array.from({length:27},(_,i)=>'market:'+String(26-i).padStart(2,'0')),'event:tie']);
  assert.deepEqual(rows[1].flows,[money('A9','out','100')]);
  assert.deepEqual(rows[2].flows,[money('A9','in','96')]);
  assert.equal(rows[1].type,'buy');
  assert.equal(rows[2].type,'sell');
  assert.deepEqual(rows[29].flows,[]);
  assert.deepEqual(rows[30].flows,[]);
  assert.equal(rows[31].status,'REFUNDED');
  db.batch=batch;
  const sellerPage=await withOwner(db,{walletKey:other,accountId:other,category:'cards',limit:50});
  assert.deepEqual(sellerPage.items.at(-1).flows,[money('A9','in','49'),money('A9','out','49')]);
  await insert(db,"UPDATE quest_card_used_tx_hashes SET ref_id='unrelated' WHERE tx_hash='refund'");
  const missing=await withOwner(db,{category:'cards',limit:50});
  assert.equal(missing.items.at(-1).status,'CANCELLED');
  assert.deepEqual(missing.items.at(-1).flows,[]);
  assert.deepEqual(rows[31].flows,[money('A9','out','49'),money('A9','in','49')]);
  assert.ok(!JSON.stringify(rows).includes(other));
  assert.doesNotMatch(JSON.stringify(rows),/private|admin/);
  db.batch=async statements=>(await batch(statements)).slice(1);
  await assert.rejects(withOwner(db),/Incomplete activity/);
});

test('ledger keeps card rewards, stake evidence and paid or legacy fusion together without exposing event payloads', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  for (const [id,status,verified] of [['pending','PENDING',0],['valid','VERIFIED',1],['review','REVIEW',0]]) {
    await insert(db,`INSERT INTO quest_card_stake_intents
      (intent_id,user_id,wallet_key,wallet_address,round_id,card_ids_json,card_count,highest_tier,total_face_raw,
       status,stake_tx_hash,card_verified,created_at,updated_at)
      VALUES(?,?,?,?,7,'[]',1,'T1','100000000000',?,'stake-hash',?,140,141)`,id,owner,owner,owner,status,verified);
  }
  for(const [id,card] of [['paid','output'],['awaiting',null],['review',null]]) {
    await insert(db,`INSERT INTO quest_card_paid_intents
      (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id,required_count)
      VALUES(?,?,?,?,'FUSE','T1',?,'5000000000',?,135,500,'[]',?,10)`,id,owner,owner,owner,'memo-'+id,other,card);
  }
  await insert(db,`INSERT INTO quest_card_used_tx_hashes(tx_hash,purpose,ref_id,created_at)
    VALUES ('confirmation','FUSE','output',135), ('legacy-hash','FUSE','older',130)`);
  const event=(id,kind,card,detail)=>insert(db,`INSERT INTO quest_card_events
    (event_id,card_id,event_type,actor_user_id,detail_json,created_at) VALUES(?,?,?,?,?,130)`,
    id,card,kind,owner,JSON.stringify({...detail,secret:'never-return',teamWalletAddress:other}));
  await event('paid-review:review','REVIEW',null,{});
  await event('paired','FUSE','output',{});
  await event('legacy','FUSE','older',{fromTier:'T1',toTier:'T2',requiredCount:10,fusionFeeA9Raw:'500',fusionFeeTxHash:'legacy-hash'});
  await event('newbie','NEWBIE_CLAIM',null,{count:3});
  await event('campaign','PROMO_MINT',null,{cardIds:['x','y']});
  await event('not-yet','WARMUP_REWARD_CONFIRMED',null,{eligibilityId:'hold',tier:'T2'});
  await insert(db,`INSERT INTO promo_claims
    (claim_id,wallet_address,amount_raw,fee_required_nano,memo,status,payout_tx_hash,created_at,expires_at,updated_at)
    VALUES ('promo1',?,'907','12','secret','COMPLETED','payment',120,130,131)`,friendly);
  await insert(db,`INSERT INTO promo_payouts
    (payout_id,claim_id,wallet_address,wallet_key,amount_raw,query_id,status,tx_hash,created_at,updated_at)
    VALUES ('pay','promo1',?,?,'907','99','CONFIRMED','payment',121,131)`,friendly,owner);
  const page=await withOwner(db);
  const byId=Object.fromEntries(page.items.map(r=>[r.id,r]));
  assert.equal(page.items.length,11);
  assert.equal(byId['event:paired'],undefined);
  assert.deepEqual(byId['payment:paid'].flows,[money('A9','out','5000000000')]);
  assert.equal(byId['payment:paid'].detail.cardCount,10);
  assert.deepEqual(byId['payment:awaiting'].flows,[]);
  assert.equal(byId['payment:review'].status,'REVIEW');
  assert.deepEqual(byId['event:legacy'].flows,[money('A9','out','500')]);
  assert.equal(byId['event:legacy'].detail.outputTier,'T2');
  assert.deepEqual(byId['stake:valid'].flows,[money('A9','lock','100000000000')]);
  assert.deepEqual(byId['stake:pending'].flows,[]);
  assert.deepEqual(byId['stake:review'].flows,[]);
  assert.equal(byId['event:not-yet'].status,'PENDING');
  assert.equal(byId['event:not-yet'].detail.cardCount,null);
  assert.equal(byId['event:newbie'].detail.cardCount,3);
  assert.equal(byId['event:campaign'].detail.cardCount,2);
  assert.deepEqual(byId['promo:promo1'].flows,[money('A9','in','907')]);
  assert.doesNotMatch(JSON.stringify(page),/secret|never-return|teamWallet|cardIds/);
  const filtered=await withOwner(db,{category:'other'});
  assert.equal(filtered.items.length,4);
  assert.ok(filtered.items.every(r=>r.category==='other'));
});

test('ledger ties paid and legacy card receipts to one output, never a quoted or replayed fee', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  for(const kind of ['FUSE','OFFICIAL_CAP']) {
    for (const i of [1,2]) {
      await insert(db,`INSERT INTO quest_card_paid_intents
        (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id)
        VALUES(?,?,?,?,?,'T1',?,'120',?,?,500,'[]',?)`,kind+i,owner,owner,owner,kind,'secret-'+kind+i,other,i,'same-'+kind);
      await insert(db,`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
        VALUES(?,?,?,?,'{"fusionFeeA9Raw":"500","fusionFeeTxHash":"untrusted"}',3)`,kind+i,'same-'+kind,kind,owner);
    }
    await insert(db,`INSERT INTO quest_card_used_tx_hashes(tx_hash,purpose,ref_id,created_at)
      VALUES(?,?,?,4)`,'tx-'+kind,kind,'same-'+kind);
  }
  const before=db.dump();
  const {items}=await withOwner(db,{category:'cards'});
  assert.deepEqual(items.map(x=>x.type).sort(),['cap','fuse']);
  for (const row of items) assert.deepEqual(row.flows,[money('A9','out','120')]);
  assert.equal(db.dump(),before);
  await insert(db,"DELETE FROM quest_card_used_tx_hashes WHERE purpose='FUSE'");
  assert.deepEqual((await withOwner(db)).items.find(x=>x.type==='fuse').flows,[]);
});

test('ledger never accepts an explicit different wallet and resolves mixed historical spellings without duplicates', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  const alternate=addressAliases(owner)[2].replaceAll('-','+').replaceAll('_','/');
  await privateOrder(db,'mixed',null,'EXPIRED',6,owner.slice(0,14).toUpperCase()+owner.slice(14));
  await privateOrder(db,'b64',null,'EXPIRED',5,alternate);
  await privateOrder(db,'different',other,'EXPIRED',4,alternate);
  await privateOrder(db,'different-chain',null,'EXPIRED',3,owner.replace('0:','-1:'));
  await insert(db,`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
    VALUES ('damaged','PROMO_MINT',?,'invalid',2),('foreign','PROMO_MINT',?,'{}',1)`,owner,other);
  const result=await withOwner(db);
  assert.deepEqual(result.items.map(x=>x.id),['order:mixed','order:b64','event:damaged']);
  assert.equal(result.items[2].status,'REVIEW');
  assert.deepEqual(result.items[2].flows,[]);
});

for (const [status, refund] of [['REFUNDED_FREE', '900'], ['REFUNDED_MINUS_FEE', '870']]) {
  test('historical ' + status + ' credits only the confirmed refund for this wallet and transfer', async () => {
    const db = createSqliteD1(FRESH_SCHEMA);
    await privateOrder(db, 'old', null, status, 100, friendly);
    const read = async () => (await withOwner(db, {category: 'chest'})).items[0];
    assert.deepEqual((await read()).flows, []);
    await receipt(db, 'old', 'REFUND', '900', refund);
    const paid = money('GRAM', 'out', '900');
    const verified = await read();
    assert.equal(verified.status, 'REFUNDED');
    assert.equal(verified.detail.txHash, 'out-old');
    assert.deepEqual(verified.flows, [paid, money('GRAM', 'in', refund)]);
    for (const fields of [
      [other, 'CONFIRMED', 'out-old', 'in-old'],
      [owner, 'PENDING', 'out-old', 'in-old'],
      [owner, 'CONFIRMED', 'wrong', 'in-old'],
      [owner, 'CONFIRMED', 'out-old', 'different'],
    ]) {
      await insert(db, 'UPDATE presale_payouts SET recipient=?, status=?, tx_hash=?, inbound_tx_hash=?', ...fields);
      const unverified = await read();
      assert.deepEqual(unverified.flows, [paid]);
      assert.equal(unverified.detail.txHash, 'in-old');
    }
  });
}

test('ledger rejects duplicate or damaged market refund evidence without losing the rest of the page', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  await listing(db,'refund',other,'CANCELLED');
  await listing(db,'valid',owner,'FILLED',99);
  await insert(db,`INSERT INTO quest_card_used_tx_hashes(tx_hash,purpose,ref_id,created_at)
    VALUES ('r1','MARKET_REFUND','refund',97),('r2','MARKET_REFUND','refund',97)`);
  await insert(db,`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
    VALUES('resolved','card-refund','MARKET_PARTIAL_RESOLVED','admin','{}',97)`);
  const seller={txHash:'p1',amountRaw:'96',destination:other};
  const fee={txHash:'p2',amountRaw:'4',destination:'0:'+'ef'.repeat(32)};
  const first={paymentTxHash:'p1',refundTxHash:'r1'},second={paymentTxHash:'p2',refundTxHash:'r2'};
  for(const [payments,refunds,valid] of [
    [[null],[first]], [[seller],['broken']], [[seller,fee],[first,first]],
    [[seller,seller],[first,second]], [[seller,fee],[second,first],true],
    [[seller,fee],[first,{...second,paymentTxHash:'p1'}]],
    [[seller,fee],[first,{...second,paymentTxHash:'other'}]],
    [[seller],[second]], [[seller],[{refundTxHash:'r1'}]],
    [[{...seller,txHash:'r1'}],[{...first,paymentTxHash:'r1'}]],
    [[{...seller,txHash:Buffer.alloc(32,19).toString('base64')},fee],[{...first,paymentTxHash:'13'.repeat(32)},second],true],
  ]) {
    await insert(db,"UPDATE quest_card_events SET detail_json=? WHERE event_id='resolved'",
      JSON.stringify({decision:'REFUND',payments,refunds}));
    for(const key of [owner,other]) {
      const {items}=await withOwner(db,{category:'cards',accountId:key,walletKey:key});
      assert.deepEqual(items.map(x=>x.id),['market:refund','market:valid']);
      if(valid) {
        assert.equal(items[0].status,'REFUNDED');
        assert.deepEqual(items[0].flows,key===owner
          ? [money('A9','out','100'),money('A9','in','100')]
          : [money('A9','in','96'),money('A9','out','96')]);
      } else {
        assert.notEqual(items[0].status,'REFUNDED');
        assert.deepEqual(items[0].flows,[]);
      }
      assert.equal(items[1].status,'FILLED');
    }
  }
});

test('ledger deduplicates paid outputs without rereading the entire wallet per row', async t => {
  const local=await createMiniflareD1();
  if(!local) return t.skip('Miniflare unavailable');
  t.after(()=>local.dispose());
  const {db}=local;
  await insert(db,`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1000)
    INSERT INTO quest_card_paid_intents(intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,
      recipient,created_at,expires_at,card_ids_json,output_card_id)
    SELECT 'id'||i,?,?,?,'FUSE','T1','memo'||i,'500',?,i,2000,'[]','out'||i FROM seq`,owner,owner,owner,other);
  await insert(db,`INSERT INTO quest_card_paid_intents(intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,
    amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id)
    VALUES ('replay',?,?,?,'FUSE','T1','replay','500',?,1200,2000,'[]','out979'),
           ('foreign',?,?,?,'FUSE','T1','foreign','500',?,1300,2000,'[]','other-card')`,
    owner,owner,owner,other,owner,other,other,owner);
  let calls=0;
  const measured={prepare:sql=>db.prepare(sql),batch:async statements=>{
    calls++;
    const results=await db.batch(statements);
    const reads=results.reduce((sum,{meta})=>sum+meta.rows_read,0);
    assert.ok(reads<500,`Expected a page of indexed lookups, read ${reads} rows`);
    assert.ok(results.every(x=>x.meta.rows_written===0));
    return results;
  }};
  const first=await withOwner(measured,{category:'cards'});
  const second=await withOwner(measured,{category:'cards',cursor:first.nextCursor});
  assert.equal(calls,2);
  assert.deepEqual([...first.items,...second.items].map(x=>x.id),
    Array.from({length:40},(_,i)=>'payment:id'+(1000-i)));

  await insert(db,`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      SELECT 'e'||intent_id,output_card_id,kind,user_id,'{}',created_at FROM quest_card_paid_intents WHERE wallet_key=?`,owner);
  await insert(db,`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,memo,ton_nano,a9_amount_raw,status,created_at,updated_at)
      SELECT intent_id,?,?,memo,'900','100','EXPIRED',created_at,created_at FROM quest_card_paid_intents WHERE wallet_key=?`,
    owner,owner,owner);
  await privateOrder(db,'unrelated',null,'EXPIRED',1000,other);
  await privateOrder(db,'legacy',null,'EXPIRED',1000,friendly);
  const mixed=await withOwner(measured,{limit:6});
  assert.ok(mixed.items.some(x=>x.id==='order:legacy'));
  assert.ok(!mixed.items.some(x=>x.id.startsWith('event:')||x.id==='order:unrelated'));
  const middle=await withOwner(measured,{cursor:'500:payment:id500',limit:6});
  assert.equal(middle.items[0].id,'order:id500');
  assert.equal(calls,4);
});

test('ledger keeps legacy aliases, receipts and tied cursors with short, full and overflowing history probes', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  for (let n=10;n>=6;n--) await privateOrder(db,'n'+n,owner,'EXPIRED',n);
  await privateOrder(db,'z',null,'REFUNDED',8,friendly);
  await receipt(db,'z','REFUND','900','850');
  await privateOrder(db,'tail',null,'EXPIRED',1,owner.toUpperCase());
  await privateOrder(db,'wrong',other,'EXPIRED',8,friendly);
  const expected=['order:n10','order:n9','order:z','order:n8','order:n7','order:n6','order:tail'];
  // Force the short probe, its exact limit, then overflow. The false
  // positives are all in the current page's time range.
  for(const n of [0,7,9]) {
    for(let i=0;i<n;i++) await privateOrder(db,'foreign'+n+'-'+i,null,'EXPIRED',9,other);
    const rows=[];
    let cursor=null;
    do {
      const page=await withOwner(db,{category:'chest',limit:2,cursor});
      rows.push(...page.items);
      assert.ok(rows.length<=expected.length);
      cursor=page.nextCursor;
    } while(cursor);
    assert.deepEqual(rows.map(x=>x.id),expected);
    assert.deepEqual(rows[2].flows,[money('GRAM','out','900'),money('GRAM','in','850')]);
  }
});

test('ledger payment cutoff excludes foreign and replayed rows and does not hide older receipts', async () => {
  const db=createSqliteD1(FRESH_SCHEMA);
  for(const [id,at,key,out] of [['one',1,owner,'a'],['again',10,owner,'a'],['other',11,other,'b'],
    ['two',5,owner,'c'],['three',7,owner,'d'],['four',9,owner,null]]) {
    await insert(db,`INSERT INTO quest_card_paid_intents
      (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json,output_card_id)
      VALUES(?,?,?,?,'FUSE','T1',?,'500',?,?,20,'[]',?)`,id,owner,key,key,id,other,at,out);
  }
  for(const [id,kind,card,at] of [['paired','FUSE','a',8],['cap','OFFICIAL_CAP','x',8],
    ['legacy','FUSE','y',7],['repeat','FUSE','y',9],['late','FUSE','z',2]]) {
    await insert(db,`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      VALUES(?,?,?,?,'{}',?)`,id,card,kind,owner,at);
  }
  const expected=['payment:four','event:cap','payment:three','event:legacy','payment:two','event:late','payment:one'];
  for(const limit of [1,2,3,6]){
    let cursor=null;
    const ids=[];
    do {
      const opts={category:'cards',limit,cursor};
      const page=await withOwner(db,opts);
      assert.deepEqual(page,await withOwner({prepare:db.prepare},opts));
      ids.push(...page.items.map(x=>x.id));
      assert.ok(ids.length<=expected.length);
      cursor=page.nextCursor;
    } while(cursor);
    assert.deepEqual(ids,expected);
  }
});
