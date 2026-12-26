import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyInterval,restoreWindow} from '../db/drafts/direct-window.mjs';
import {makeCheckoutQuote} from '../src/presale-checkout-quote.mjs';
import {CHEST_MALL_CATALOG,CHEST_REFUND_GAS_NANO} from '../src/chest-engine.mjs';
import {guardedCheckout} from './helpers/direct-checkout.mjs';

const hash=i=>i.toString(16).padStart(64,'0'),address=i=>'0:'+hash(i);
const sale=address(12),hot=address(13),master=address(14),buyer=address(15);
const config={sale,hot,master,height:500};
function sample(){
  const sku=CHEST_MALL_CATALOG.chest_silver;
  const orders=[1,2,3,4].map(i=>{
    const orderId=hash(i).slice(32);
    const o={orderId,walletAddress:buyer,walletKey:buyer,skuId:'chest_silver',openMode:'INSTANT',direct:false,
      a9AmountRaw:sku.baseA9Raw,memo:'buy:'+orderId,createdAt:200,expiresAt:500,tonNano:sku.priceNano,
      status:i<3?'COMPLETED':'EXPIRED',inboundTxHash:i<3?hash(i):null,payoutTxHash:i<3?hash(i+20):null};
    o.checkoutQuoteJson=makeCheckoutQuote(o,{network:'mainnet',jettonMasterAddress:master,saleWalletAddress:sale,
      deliveryFeeNano:BigInt(sku.deliveryFeeNano),refundFeeNano:CHEST_REFUND_GAS_NANO,userFaultFeeNano:null});
    return o;
  });
  const row=(i,prior)=>({hash:hash(i),lt:String(i),prior:String(prior),prev:hash(prior),time:i<=2?300:150,block:120,
    sender:buyer,text:i<=2?orders[i-1].memo:null,amount:i<=2?sku.totalPayNano:'1'});
  const account=(address,rows)=>({address,fromTime:100,toTime:4200,hash:rows[0].hash,lt:rows[0].lt,rows});
  const proof={start:{seq:100,time:100,root:hash(60),file:hash(61)},finish:{seq:400,time:4200,root:hash(62),file:hash(63)},
    accounts:[account(sale,[row(2,1),row(1,0)]),account(hot,[row(3,0)])]};
  return {proof,orders};
}

test('isolated historical interval allows idle tails, rejects mutated history and never accepts an unpinned transcript',async()=>{
  const {proof,orders}=sample();
  assert.deepEqual(verifyInterval(proof,orders,config).ids,orders.slice(2).map(o=>o.orderId));
  await assert.rejects(restoreWindow({},proof,config),/UNVERIFIED_LEGACY_WINDOW/);
  const cases=[
    p=>p.accounts.pop(),p=>p.accounts.reverse(),p=>p.accounts[1].address=sale,
    p=>p.accounts[0].rows.shift(),p=>p.accounts[0].rows.pop(),p=>p.accounts[1].hash=hash(82),
    p=>p.accounts[0].rows[0].prev=hash(77),p=>p.accounts[1].rows[0].prior='3',
    p=>p.accounts[1].rows[0].time=201,p=>p.accounts[1].rows[0].text=orders[2].memo,
    p=>p.accounts[0].rows[0].amount='0',p=>p.accounts[0].rows[0].sender=hot,
    p=>p.accounts[0].rows[0].block=401,p=>p.accounts[0].rows[1].time=301,
    p=>p.finish.seq=451,p=>p.start.root=hash(0),p=>p.finish.file=p.start.file,
    p=>p.start.time=200,p=>p.finish.time=p.accounts[0].toTime=p.accounts[1].toTime=4100,
    (p,o)=>o[2].memo=o[0].memo,(p,o)=>o[2].walletKey=hot,(p,o)=>o[2].direct=true,
    (p,o)=>o[2].inboundTxHash=hash(42),(p,o)=>o[2].expiresAt--,(p,o)=>o.pop(),
  ];
  for(const change of cases){
    const {proof:p,orders:o}=sample();change(p,o);
    assert.throws(()=>verifyInterval(p,o,config),/UNVERIFIED_LEGACY_WINDOW/,String(change));
  }
});

for(const d1 of [false,true])test('no synthetic anchor can release an expired order D1='+d1,async t=>{
  const {DB}=await guardedCheckout(t,d1);
  const {proof,orders}=sample();
  await assert.rejects(restoreWindow(DB,proof,config),/UNVERIFIED_LEGACY_WINDOW/);
  await assert.rejects(DB.prepare("INSERT INTO direct_legacy_window VALUES(1,'a','b',100,4200,'{}')").run(),/constraint/i);
  for(const name of ['direct_legacy_window','direct_legacy_clear','direct_closed','direct_scan_proofs'])
    assert.equal((await DB.prepare('SELECT count(*) n FROM '+name).first()).n,0);
});
