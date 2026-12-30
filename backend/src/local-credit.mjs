// Private SQLite adapter for the candidate. It has no network or payment transport.
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {addressKey} from './ton-address.mjs';
import {grantTerms} from './grant-terms.mjs';
export const ledgerSQL=readFileSync(new URL('../local/ledger.sql',import.meta.url),'utf8');
const ensure=(ok,code='AWARD_MISMATCH')=>{if(!ok)throw Error(code)};
const verify=(db,work)=>{
 if(db.isTransaction)return work();
 db.exec('BEGIN IMMEDIATE');
 try{const x=work();db.exec('COMMIT');return x}
 catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
};
export class LocalCredit {
 constructor(db,attached=false){
  this.db=db; this.p=attached?'simulator.':'';
  // Multiple demo rooms can contain one wallet under different local person IDs.
  db.exec(attached?ledgerSQL.replaceAll('IF NOT EXISTS p0_','IF NOT EXISTS simulator.p0_').replace('wallet TEXT UNIQUE','wallet TEXT'):ledgerSQL);
  this.up=db.prepare(`INSERT INTO ${this.p}p0_balances(account,wallet,available) VALUES(?,?,?) ON CONFLICT(account)
    DO UPDATE SET available=excluded.available WHERE wallet=excluded.wallet`);
 }
 // This is an internal balance projection; never accept an amount from a browser.
 project(account,wallet,raw){
  const key=addressKey(wallet);ensure(key&&this.up.run(String(account),key,String(raw)).changes===1,'BALANCE_IDENTITY');
 }
 budget(scope,club){
  return this.db.prepare(`SELECT count(*) n,coalesce(sum(club=?),0) team FROM ${this.p}p0_receipts WHERE scope=? AND kind='starter'`).get(String(club),scope);
 }
 transfer(ref,card,buyer,seller,gross,fee) {
  ensure(this.db.isTransaction,'TRANSACTION_REQUIRED');
  this.db.prepare('INSERT INTO '+this.p+'p0_fills VALUES(?,?,?,?,?,?,?)')
    .run(ref,card,String(buyer),String(seller),String(gross),String(fee),Math.floor(Date.now()/1000));
  const balance=this.db.prepare('SELECT available FROM '+this.p+'p0_balances WHERE account=?');
  return {debit:BigInt(balance.get(String(buyer)).available),credit:BigInt(balance.get(String(seller)).available)};
 }
 lookup(ref){return this.db.prepare('SELECT * FROM '+this.p+'p0_receipts WHERE ref=?').get(ref)}
 confirm(grant,expected){
  // A T9 confirmation is never authority to recreate a missing local credit.
  const {account,kind,scope,amount,round,ref,club,card}=grant,wallet=addressKey(grant.wallet);
  const old=this.lookup(ref);
  ensure(old&&old.receipt===expected,'RECEIPT_MISMATCH');
  for(const [k,v] of Object.entries({account,wallet,kind,scope,amount,round,club,card}))ensure(old[k]===v);
  const b=this.db.prepare('SELECT available FROM '+this.p+'p0_balances WHERE account=? AND wallet=?').get(account,wallet);
  ensure(b,'ACCOUNT_NOT_BOUND');
  return {receipt:old.receipt,ref,posted:false,available:b.available};
 }
 post(grant){
  return verify(this.db,()=>{
   const {account,kind,scope,amount,round,ref,club,card}=grant,wallet=addressKey(grant.wallet);
   ensure(account&&wallet&&ref&&club&&Number.isSafeInteger(scope)&&scope>0&&Number.isSafeInteger(round)&&round>=1&&round<=53);
   const b=this.db.prepare('SELECT available FROM '+this.p+'p0_balances WHERE account=? AND wallet=?').get(account,wallet);
   ensure(b,'ACCOUNT_NOT_BOUND');
   const old=this.lookup(ref);
   if(old){
    for(const [k,v] of Object.entries({account,wallet,kind,scope,amount,round,club,card}))ensure(old[k]===v);
    return {receipt:old.receipt,ref,posted:false,available:b.available};
   }
   const issue=grantTerms(grant,b.available,kind==='starter'?this.budget(scope,club):null);
   ensure(!issue,issue);
   const receipt='A9-'+randomUUID(),available=String(BigInt(b.available)+BigInt(amount));
   this.db.prepare('INSERT INTO '+this.p+'p0_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(ref,account,wallet,kind,amount,card,round,club,scope,receipt,Date.now());
   this.project(account,wallet,available);
   return {receipt,ref,posted:true,available};
  });
 }
}
