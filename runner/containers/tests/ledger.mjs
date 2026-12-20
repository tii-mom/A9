// Docker-only fixture. The SQLite ledger and the simulated chain survive client restarts.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createSqliteFileD1 } from '../../../backend/src/d1-http-client.mjs';
import { D1PresaleStore } from '../../../backend/src/d1-growth-store.mjs';
import { bridge } from '../d1-bridge.mjs';

const now = 1800000000, hot = '0:'+'1'.repeat(64), buyer = '0:'+'3'.repeat(64);
const db = createSqliteFileD1(':memory:');
db.exec(readFileSync('/fixtures/schema.sql','utf8'));
const engine = new D1PresaleStore({db,hotWalletAddress:hot,open:true,network:'testnet',jettonMasterAddress:'0:'+'2'.repeat(64)});
const order = await engine.createOrderIntent(buyer,null,now,{skuId:'chest_bronze',idempotencyKey:'isolated-docker-test'});
let released = false, sends = 0, boots = 0, resumed = 0, standby = 0;
const state = async () => {
  const row = await db.prepare('SELECT status,attempts FROM presale_payouts LIMIT 1').first();
  const chain = await db.prepare('SELECT last_lt FROM chain_scan_cursors LIMIT 1').first();
  const cards = await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE tier='T2'").first();
  const result = await db.prepare('SELECT status FROM presale_orders LIMIT 1').first();
  return {boots,standby,sends,resumed,cursor:chain?.last_lt,status:result.status,payout:row?.status,
    attempts:row?.attempts,cards:cards.n};
};
http.createServer(async (req,res) => {
  const json = data => {res.setHeader('content-type','application/json'); res.end(JSON.stringify(data));};
  try {
    if (req.url === '/state') return json(await state());
    if (req.url === '/boot') {boots++;return json({sends});}
    if (req.url === '/standby') {standby++;return json({});}
    if (req.url === '/unlock') {released = true;return json({});}
    if (req.url === '/credit') {sends++;return json({});}
    if (req.url === '/inbound') return json({txHash:'bc'.repeat(32),from:buyer,to:hot,valueNano:String(order.payTonNano),
      utime:now+1,finality:'finalized',mcBlockSeqno:2,memo:order.memo});
    if (req.url === '/resume') {resumed++;return json({});}
    if (req.url === '/gate') return json({released});
    let body = '';
    for await (const chunk of req) body += chunk;
    const response = await bridge(new Request('http://'+req.headers.host+req.url,
      {method:req.method,headers:req.headers,body}),db,'live');
    if (!response.ok) {
      const item = JSON.parse(body);
      const classes = (item.batch ?? [item]).map(s=>s.sql.match(/\b(?:FROM|UPDATE|INTO)\s+([\w]+)/i)?.[1] || 'other');
      console.log('fixture status',response.status,classes.join(','));
    }
    res.writeHead(response.status,{'content-type':'application/json'});
    res.end(await response.text());
  } catch {res.writeHead(500);res.end();}
}).listen(80,'0.0.0.0',()=>console.log('fixture ready'));
