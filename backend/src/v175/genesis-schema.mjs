import {continuityVersion} from './continuity-schema.mjs';
import {minimum,genesisBasis} from '../genesis-gates.mjs';
export const version='0018_genesis_gate.sql';
// An authorization is recorded once by the offline importer in the SAME batch as its signed document.
// Previously committed orders never need a new permit for payment review, delivery, refund or opening.
const statements=[
 'CREATE INDEX g18_pending_owner ON c17_orders(owner,wallet)',
 'CREATE TABLE g18_reviews(id TEXT PRIMARY KEY NOT NULL REFERENCES c17_orders(id),at INTEGER NOT NULL)',
 ...['UPDATE','DELETE'].map(op=>`CREATE TRIGGER g18_review_${op} BEFORE ${op} ON g18_reviews BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END`),
 `CREATE TRIGGER g18_pending BEFORE INSERT ON c17_orders WHEN substr(NEW.id,1,3)='pc_' AND EXISTS(
  SELECT 1 FROM c17_live WHERE kind IS NULL AND (owner=NEW.owner OR wallet=NEW.wallet))
  BEGIN SELECT RAISE(ABORT,'PERIOD_PENDING'); END`,
 `CREATE TABLE g18_approvals(seq INTEGER PRIMARY KEY REFERENCES inv_receipts(seq),
  kind TEXT NOT NULL CHECK(kind IN('ORDER_ROUND','LEGACY_ONLY','${genesisBasis}')),
  evidence TEXT NOT NULL CHECK(length(evidence)=64),approved_round INTEGER NOT NULL,
  count5 INTEGER,face5 INTEGER,count6 INTEGER,
  CHECK(kind<>'${genesisBasis}' OR (approved_round>=1 AND count5 IS NOT NULL AND face5 IS NOT NULL AND count6 IS NOT NULL
   AND count5>=${minimum.count} AND face5>=${minimum.face} AND count6>=${minimum.all})))`,
 ...['UPDATE','DELETE'].map(op=>`CREATE TRIGGER g18_keep_${op} BEFORE ${op} ON g18_approvals BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END`),
 `CREATE TRIGGER g18_scope BEFORE INSERT ON inv_admissions WHEN EXISTS(
  SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id AND version='F40') AND NOT EXISTS(
  SELECT 1 FROM c17_scope s JOIN g18_approvals a USING(seq) WHERE s.seq=NEW.policy AND a.kind=s.rare AND s.proof=a.evidence)
  BEGIN SELECT RAISE(ABORT,'SCOPE_REQUIRED'); END`,
 `CREATE TRIGGER g18_issue BEFORE INSERT ON c17_period WHEN NEW.basis<>'${genesisBasis}' OR NOT EXISTS(
  SELECT 1 FROM g18_approvals a JOIN inv_issues i USING(seq) WHERE a.seq=NEW.seq AND a.kind=NEW.basis
  AND NEW.evidence=a.evidence AND NEW.batch=i.batch_id AND a.approved_round<CASE WHEN NEW.number=2 THEN 11 ELSE i.first_round END)
  BEGIN SELECT RAISE(ABORT,'GENESIS_REQUIRED'); END`,
 `CREATE TRIGGER g18_buy BEFORE INSERT ON c17_orders WHEN NOT EXISTS(
  SELECT 1 FROM c17_period p JOIN g18_approvals a USING(seq) WHERE p.batch=NEW.batch AND p.basis='${genesisBasis}'
  AND p.basis=a.kind AND p.evidence=a.evidence)
  BEGIN SELECT RAISE(ABORT,'GENESIS_REQUIRED'); END`,
 `CREATE TRIGGER g18_receipt BEFORE INSERT ON presale_inbound_txs
  WHEN EXISTS(SELECT 1 FROM c17_resolution WHERE receipt=NEW.tx_hash)
  BEGIN SELECT RAISE(ABORT,'DUPLICATE_RECEIPT'); END`,
 `CREATE TRIGGER g18_id BEFORE INSERT ON presale_orders WHEN EXISTS(SELECT 1 FROM c17_orders WHERE id=NEW.order_id)
  BEGIN SELECT RAISE(ABORT,'DUPLICATE_ORDER'); END`
];
export const ddl=Object.freeze(Object.fromEntries(statements.map(sql=>[sql.split(' ')[2].split('(')[0],sql])));
export function genesisPrefix(rows){
 const chain=rows.filter(r=>r.part===0),last=chain.at(-1);
 if(last?.name!==version)return rows;
 if(chain.at(-2)?.name!==continuityVersion||chain.at(-2).id+1!==last.id)return null;
 for(const [name,sql] of Object.entries(ddl))if(!rows.some(r=>r.part===1&&r.name===name&&r.sql===sql))return null;
 return rows.filter(r=>r!==last&&!(r.part===1&&Object.hasOwn(ddl,r.name)));
}
