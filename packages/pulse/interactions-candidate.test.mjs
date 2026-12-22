import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {buildV15ConfigPayload,mapV15RoundDetail} from '../../backend/src/v15-indexer.mjs';
import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS,FUSION_RECIPES,QUEST_CARD_TIERS} from '../../backend/src/quest-card-engine.mjs';
import {pinnedTicketAddress,pinnedWalletAddress} from '../../backend/src/v175/address.mjs';
import {transactions} from './transactions.mjs';
import {verifyOrder} from './transactions/checkout.js';

const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
const address=char=>'0:'+char.repeat(64);
const wallet=address('3'),seller=address('5'),rc=address('1'),master=address('2'),team=address('4'),hot=address('7');
const jettonWallet=await pinnedWalletAddress({owner:wallet,jettonMaster:master});
const exitAddress=await pinnedTicketAddress({owner:wallet,rc,roundId:2});
const claimAddress=await pinnedTicketAddress({owner:wallet,rc,roundId:1});
const skus=Object.values(CHEST_MALL_CATALOG);
const mime={css:'text/css',html:'text/html',js:'text/javascript',json:'application/json',svg:'image/svg+xml',
  png:'image/png',avif:'image/avif',webp:'image/webp',woff2:'font/woff2',ico:'image/x-icon',txt:'text/plain'};

const card=(cardId,tier,owner=wallet,overrides={})=>({
  cardId,tier,status:'OWNED',sourceKind:'CHEST',tradable:true,fusable:tier!=='T5',
  faceValueRaw:QUEST_CARD_TIERS[tier].faceValueRaw,ownerUserId:owner,ownerWalletKey:owner,...overrides,
});

function fixture({surface,writeEnabled,channels={}}) {
  const ms=Date.now(),now=Math.floor(ms/1000);
  const config=buildV15ConfigPayload({
    A9_PROTOCOL_VERSION:'v17.5',A9_NETWORK:'mainnet',
    A9_ROUND_CONTROLLER_ADDRESS:rc,A9_JETTON_MASTER_ADDRESS:master,A9_TEAM_WALLET_ADDRESS:team,
  },{currentRoundId:2,syncedAt:ms,poolRemainingRaw:'5103000000000000000'});
  config.checkoutChannels={web:surface==='web'&&writeEnabled,mini:false,...channels};
  config.presaleHotWallet={
    enabled:true,address:hot,pricingModel:'CHEST_MALL_SKUS',deliveryFeeNano:'60000000',
    refundFeeNano:'30000000',open:writeEnabled,launchOnly:false,allowedSkus:skus.map(item=>item.skuId),
  };
  config.chestMall={enabled:true,skus};
  config.questCards={
    enabled:true,marketEnabled:writeEnabled,fuseEnabled:writeEnabled,officialCapEnabled:writeEnabled,
    stakeEnabled:writeEnabled,tiers:QUEST_CARD_TIERS,fusionRecipes:FUSION_RECIPES,
    maxSlotsPerRound:3,maxNewbieSlotsPerRound:1,marketFeeBps:400,marketDiscountFeeBps:200,
    marketLockSec:180,marketFrontendCountdownSec:120,teamWalletAddress:team,
  };
  const makeRound=(roundId,status,close,amount)=>(
    {...mapV15RoundDetail(roundId,{
      status,stakeOpenAt:status===1?now-80000:close-86400,stakeCloseAt:close,
      qualifiedCandles:status===2?8:0,twap24hUsdE8:'116000',targetPriceUsdE8:'174000',
      totalStakeRaw:amount,settledAt:status===2?close+43265:0,
    },[],now,{}),
    pendingDeposits:0,chainReadAt:ms-1000,chainReadStale:false,
    network:'mainnet',protocolVersion:'v17.5',controller:rc}
  );
  const rounds=[makeRound(1,2,now-50000,'8000000000'),makeRound(2,1,now+300,'42000000000')];
  const claimTicket={
    protocolVersion:'v17.5',owner:wallet,rc,pending:false,exited:false,principalDone:false,
    rewardClaimedRaw:'0',amountRaw:'1000000000000',lockedRemainingRaw:'0',roundId:1,
    ticketAddress:claimAddress,ticketAddressRaw:claimAddress,canEarlyExit:false,canClaim:true,
    roundState:'SUCCEEDED',claimablePrincipalRaw:'1000000000000',claimableRewardRaw:'123',
    actionableClaimRaw:'1000000000123',claimableTotalRaw:'1000000000123',
  };
  const exitTicket={
    protocolVersion:'v17.5',owner:wallet,rc,pending:false,exited:false,principalDone:false,
    rewardClaimedRaw:'0',amountRaw:'1000000000000',lockedRemainingRaw:'0',roundId:2,
    ticketAddress:exitAddress,ticketAddressRaw:exitAddress,canEarlyExit:true,canClaim:false,
    roundState:'STAKING_OPEN',earlyExitRefundRaw:'850000000000',earlyExitBurnRaw:'150000000000',
    claimablePrincipalRaw:'0',claimableRewardRaw:'0',claimableTotalRaw:'0',actionableClaimRaw:'0',
  };
  const fusionCards=Array.from({length:10},(_,i)=>
    card('qc_'+String(0x110+i).padStart(12,'0'),'T1'));
  const stakeCard=card('qc_000000000101','T2');
  const saleCard=card('qc_000000000102','T2');
  const buyerCards=[stakeCard,saleCard,...fusionCards,card('qc_000000000201','T2')];
  const sellerCard=card('qc_000000000301','T2',seller);
  const listing={
    listingId:'qcl_000000000001',tier:'T2',askA9Raw:'100000000000',faceValueRaw:QUEST_CARD_TIERS.T2.faceValueRaw,
    cardId:sellerCard.cardId,status:'OPEN',sellerUserId:seller,sellerWalletKey:seller,sellerWalletAddress:seller,
    buyerWalletKey:null,buyerWalletAddress:null,orderMemo:null,buyerUserId:null,
    paymentSubmitted:false,reconcileStatus:null,createdAt:now-10,updatedAt:now-10,
  };
  const orderId='ab'.repeat(16);
  const bronze={...CHEST_MALL_CATALOG.chest_bronze};
  const pendingOrder={
    orderId:'cd'.repeat(16),walletKey:wallet,walletAddress:wallet,network:'mainnet',
    skuId:bronze.skuId,status:'PENDING_PAYMENT',inboundTxHash:null,payoutTxHash:null,refundTonNano:'0',
    payTonNano:bronze.totalPayNano,totalA9Raw:bronze.baseA9Raw,memo:'buy:'+'cd'.repeat(16),
  };
  const state={
    surface,writeEnabled,config,rounds,cards:structuredClone(buyerCards),tickets:[structuredClone(claimTicket)],
    listings:[structuredClone(listing)],sellerCards:[structuredClone(sellerCard)],orders:[pendingOrder],
    pendingStakeIntents:[],pendingIntents:[],requests:[],submissions:[],signingActions:[],
    exitTicket:structuredClone(exitTicket),orderTemplate:structuredClone(pendingOrder),
    listingTemplate:structuredClone(listing),loggedIn:false,seq:0,orderId,
  };
  return state;
}

function payableOrder(state,sku) {
  const now=Math.floor(Date.now()/1000);
  return {...state.orderTemplate,orderId:state.orderId,skuId:sku.skuId,memo:'buy:'+state.orderId,
    payTonNano:String(sku.totalPayNano),totalA9Raw:String(sku.baseA9Raw),baseA9Raw:String(sku.baseA9Raw),
    cardQuotaA9Raw:String(sku.cardQuotaA9Raw),tonNano:String(sku.priceNano),
    deliveryFeeNano:String(sku.deliveryFeeNano),refundPolicyVersion:'return-gas-minimum-v1',
    refundFeeNano:'30000000',userFaultFeeNano:null,openMode:'INSTANT',quoteState:'LOCKED',
    paymentAvailable:true,checkoutQuoteVersion:2,chestRewardVersion:sku.chestRewardVersion,
    bonusA9Raw:'0',payTo:hot,expiresAt:now+600,cardDeliveryStatus:'PENDING'};
}

function publicMine(state) {
  const summaryByTier=Object.fromEntries(Object.keys(QUEST_CARD_TIERS).map(tier=>[
    tier,{owned:state.cards.filter(item=>item.tier===tier&&item.status==='OWNED').length},
  ]));
  return {...state.newbie,cards:structuredClone(state.cards),summaryByTier,pendingStakeIntents:structuredClone(state.pendingStakeIntents)};
}

function apiResponse(route,data,status=200) {
  const requestOrigin=route.request().headers().origin;
  return route.fulfill({status,contentType:'application/json',headers:{
    'access-control-allow-origin':requestOrigin||'*',
    ...(requestOrigin?{'access-control-allow-credentials':'true'}:{}),
  },
    body:JSON.stringify(status<400?{ok:true,data}:{ok:false,error:data})});
}

async function openCandidate(t,surface,{writeEnabled=true,viewport,channels={},embedded=false,deferNavigation=false,supply}={}) {
  const dir=await mkdtemp(join(tmpdir(),'a9-candidate-ui-'));
  const out=join(dir,surface);
  const browser=await chromium.launch({
    executablePath:process.env.A9_CHROMIUM_EXECUTABLE,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
  await transactions({out,surface});
  const origin=surface==='web'?'https://a9.lat':'https://app.a9.lat';
  const page=await browser.newPage({
    viewport:viewport||(surface==='web'?{width:1280,height:900}:{width:320,height:568}),
    hasTouch:surface==='mini',serviceWorkers:'block',reducedMotion:'reduce',
  });
  page.setDefaultTimeout(5000);
  const state=fixture({surface,writeEnabled,channels});
  state.supply=supply;
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  page.on('requestfailed',request=>errors.push('request failed '+request.url()));
  await page.exposeFunction('candidateConnect',async payload=>{
    state.loggedIn=true;
    return {
      account:{address:wallet,chain:'-239',publicKey:'11'.repeat(32),walletStateInit:'te6ccgEBAQEAAgAAAA=='},
      connectItems:{tonProof:{proof:{payload}}},
    };
  });
  await page.exposeFunction('candidateSend',tx=>{
    state.submissions.push(tx);
    return {boc:'offline-demo-boc'};
  });
  const built=async name=>readFile(join(out,name));
  const responseFor=async(route,method,path,url,body)=>{
    const now=Math.floor(Date.now()/1000);
    if (method==='GET'&&path==='/api/cards/supply-transparency') return apiResponse(route,state.supply || null);
    if (method==='GET'&&path==='/api/config') return apiResponse(route,state.config);
    if (method==='GET'&&path==='/api/rounds') return apiResponse(route,state.rounds);
    if (method==='POST'&&path==='/api/auth/ton-proof/payload') {
      return apiResponse(route,{payload:'candidate-proof',expiresAt:now+300,...(surface==='mini'?{attemptToken:body.attempt}:{})});
    }
    if (method==='POST'&&path==='/api/auth/ton-proof/verify') {
      const transport=surface==='mini'?'bearer':'cookie';
      const data={walletKey:wallet,network:'-239',transport,
        ...(surface==='mini'?{bearerToken:'ab'.repeat(32),expiresAt:now+600}:{})};
      const requestOrigin=route.request().headers().origin;
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,data}),
        headers:{'access-control-allow-origin':requestOrigin||'*','access-control-allow-credentials':'true',
          ...(surface==='web'?{'set-cookie':'a9sid=candidate; Path=/; Secure; SameSite=Lax'}:{})}});
    }
    if (method==='GET'&&path==='/api/auth/session') {
      const transport=surface==='mini'?'bearer':'cookie';
      return apiResponse(route,{authenticated:state.loggedIn,walletKey:wallet,transport,network:'-239'});
    }
    if (method==='POST'&&path==='/api/auth/logout') return apiResponse(route,{loggedOut:true});
    if (method==='GET'&&path==='/api/me') {
      return apiResponse(route,{walletKey:wallet,network:'-239',purpose:surface==='mini'?'bearer':'cookie',referralCode:'CAND01'});
    }
    if (method==='GET'&&path.startsWith('/api/rounds/')) {
      const id=Number(path.split('/').at(-1));
      return apiResponse(route,state.rounds.find(item=>item.roundId===id));
    }
    if (method==='GET'&&path.startsWith('/api/user/')) {
      if (state.balanceGate) await state.balanceGate;
      const params=url.searchParams,from=Number(params.get('fromRound')||1),to=Number(params.get('toRound')||2);
      if(params.get('view')==='balance') return apiResponse(route,{
        walletAddress:wallet,privateDataVisible:true,balanceAvailable:true,ticketsAvailable:true,
        a9BalanceRaw:state.balance||'1100000000000',lockedRaw:'1000000000000',claimableRaw:'1000000000123',
        tickets:state.tickets.map(({roundState,exited,pending,rewardClaimedRaw,claimableRewardRaw,lockedRemainingRaw})=>
          ({roundState,exited,pending,rewardClaimedRaw,claimableRewardRaw,lockedRemainingRaw})),
      });
      return apiResponse(route,{
        walletAddress:wallet,protocolVersion:'v17.5',privateDataVisible:true,balanceAvailable:true,
        ticketsAvailable:true,jettonWallet,a9BalanceRaw:state.balance||'1100000000000',lockedRaw:'1000000000000',
        claimableRaw:'1000000000123',ticketRange:{fromRound:from,toRound:to,currentRoundId:2},
        tickets:structuredClone(state.tickets.filter(item=>item.roundId>=from&&item.roundId<=to)),
      });
    }
    if (method==='GET'&&path==='/api/cards/mine') return apiResponse(route,publicMine(state));
    if (method==='POST'&&path==='/api/cards/stake-intent') {
      const chosen=state.cards.filter(item=>body.cardIds.includes(item.cardId));
      const total=chosen.reduce((sum,item)=>sum+BigInt(item.faceValueRaw),0n).toString();
      const intentId='qsi_000000000001';
      const order={intentId,walletKey:wallet,walletAddress:wallet,roundId:body.roundId,cardIds:[...body.cardIds],
        cardVerified:false,status:'PENDING',reconciliationStatus:'PENDING',
        stakeQueryId:BigInt('0x'+intentId.slice(4)).toString(),totalFaceRaw:total,requiredStakeA9Raw:total,
        expiresAt:now+900};
      state.pendingStakeIntents=[order];
      return apiResponse(route,order);
    }
    if (method==='POST'&&/^\/api\/cards\/stake-intent\/[^/]+\/signing-prepare$/.test(path)) {
      const order=state.pendingStakeIntents[0];
      return apiResponse(route,{intentId:order.intentId,prepared:true,expiresAt:order.expiresAt});
    }
    if (method==='POST'&&path==='/api/cards/stake-verify') {
      const order=state.pendingStakeIntents.find(item=>item.intentId===body.intentId);
      state.pendingStakeIntents=[];
      state.cards=state.cards.filter(item=>!order.cardIds.includes(item.cardId));
      if (!state.tickets.some(item=>item.roundId===2)) state.tickets.push(structuredClone(state.exitTicket));
      return apiResponse(route,{...order,status:'VERIFIED',cardVerified:true,stakeTxHash:'34'.repeat(32)});
    }
    if (method==='GET'&&path===('/api/presale/orders/'+encodeURIComponent(wallet))) {
      return apiResponse(route,structuredClone(state.orders));
    }
    if (method==='POST'&&/^\/api\/presale\/orders\/[a-f0-9]{32}\/cancel$/.test(path)) {
      const id=path.split('/')[4],order=state.orders.find(item=>item.orderId===id);
      order.status='CANCELLED';
      return apiResponse(route,{...order,status:'CANCELLED'});
    }
    if (method==='POST'&&path==='/api/presale/intent') {
      const sku=skus.find(item=>item.skuId===body.skuId);
      const order=payableOrder(state,sku);
      state.orders.unshift(order);
      return apiResponse(route,order);
    }
    if (method==='GET'&&path==='/api/cards/payment-intents') {
      return apiResponse(route,{items:structuredClone(state.pendingIntents)});
    }
    if (method==='POST'&&path==='/api/cards/payment-intents') {
      const id='qpi_'+String(0x123456+state.seq++).padStart(24,'0');
      const recipe=FUSION_RECIPES[body.tier];
      const intent={intentId:id,kind:body.kind,tier:body.tier,requiredCount:recipe.requiredCount,
        recipeVersion:'v3',amountRaw:recipe.feeA9Raw,recipient:team,
        memo:'fuse:'+body.tier+':'+BigInt('0x'+id.slice(4)).toString(),expiresAt:now+300,
        status:'PENDING',cardIds:[...body.cardIds]};
      state.pendingIntents.unshift(intent);
      state.cards=state.cards.map(item=>body.cardIds.includes(item.cardId)?{...item,status:'LOCKED_FOR_FUSION'}:item);
      return apiResponse(route,intent);
    }
    if (method==='POST'&&/^\/api\/cards\/payment-intents\/qpi_[a-f0-9]+\/confirm$/.test(path)) {
      const id=path.split('/').at(-2),intent=state.pendingIntents.find(item=>item.intentId===id);
      const fromTier=intent.tier,toTier=FUSION_RECIPES[fromTier].toTier;
      const output=card('qc_000000000401',toTier);
      state.cards=state.cards.filter(item=>!intent.cardIds.includes(item.cardId)).concat(output);
      state.pendingIntents=state.pendingIntents.filter(item=>item.intentId!==id);
      return apiResponse(route,{outputCard:output});
    }
    if (method==='GET'&&path==='/api/market/listings') {
      return apiResponse(route,{items:structuredClone(state.listings.filter(item=>item.status==='OPEN')),nextCursor:null});
    }
    if (method==='POST'&&path==='/api/market/listings') {
      const source=state.cards.find(item=>item.cardId===body.cardId);
      const listingId='qcl_'+String(0x500000+state.seq++).padStart(12,'0');
      const created={...state.listingTemplate,listingId,cardId:source.cardId,tier:source.tier,askA9Raw:body.askA9Raw,
        faceValueRaw:source.faceValueRaw,status:'OPEN',sellerUserId:wallet,sellerWalletKey:wallet,
        sellerWalletAddress:wallet,buyerWalletKey:null,buyerWalletAddress:null,orderMemo:null,
        paymentSubmitted:false,reconcileStatus:null,lockedAt:null,lockUntil:null,createdAt:now,updatedAt:now};
      state.listings.push(created);
      return apiResponse(route,created);
    }
    if (method==='PATCH'&&/^\/api\/market\/listings\/qcl_[a-f0-9]+$/.test(path)) {
      const listingItem=state.listings.find(item=>item.listingId===path.split('/').at(-1));
      listingItem.askA9Raw=body.askA9Raw;
      return apiResponse(route,{...listingItem});
    }
    if (method==='POST'&&/^\/api\/market\/listings\/qcl_[a-f0-9]+\/cancel$/.test(path)) {
      const listingItem=state.listings.find(item=>item.listingId===path.split('/')[4]);
      listingItem.status='CANCELLED';
      return apiResponse(route,{listingId:listingItem.listingId,status:'CANCELLED'});
    }
    if (method==='POST'&&/^\/api\/market\/listings\/qcl_[a-f0-9]+\/lock$/.test(path)) {
      const listingItem=state.listings.find(item=>item.listingId===path.split('/')[4]);
      const fee=BigInt(listingItem.askA9Raw)*400n/10000n,sellerNet=BigInt(listingItem.askA9Raw)-fee;
      const memo='A9MKT:'+listingItem.listingId+':'+'12ab34cd';
      Object.assign(listingItem,{status:'LOCKED',buyerUserId:wallet,buyerWalletKey:wallet,
        buyerWalletAddress:wallet,orderMemo:memo,feeBps:400,teamFeeA9Raw:fee.toString(),
        sellerNetA9Raw:sellerNet.toString(),paymentSubmitted:false,reconcileStatus:null,
        lockedAt:now,lockUntil:now+180,updatedAt:now});
      return apiResponse(route,{listing:{...listingItem},appliedVoucherId:null,
        frontendCountdownSec:120,backendLockSec:180,dualTransferPlan:{
          memo,sellerTransfer:{to:seller,a9AmountRaw:sellerNet.toString(),memo},
          teamFeeTransfer:{to:team,a9AmountRaw:fee.toString(),memo},
        }});
    }
    if (method==='POST'&&/^\/api\/market\/listings\/qcl_[a-f0-9]+\/payment-prepare$/.test(path)) {
      const listingItem=state.listings.find(item=>item.listingId===path.split('/')[4]);
      listingItem.reconcileStatus='PAYMENT_PREPARED_BOUNDED';
      return apiResponse(route,{prepared:true,listingId:listingItem.listingId,expiresAt:listingItem.lockUntil});
    }
    if (method==='POST'&&/^\/api\/market\/listings\/qcl_[a-f0-9]+\/confirm$/.test(path)) {
      const listingItem=state.listings.find(item=>item.listingId===path.split('/')[4]);
      const moved=state.sellerCards.find(item=>item.cardId===listingItem.cardId);
      Object.assign(listingItem,{status:'FILLED',paymentSubmitted:true,reconcileStatus:null,
        buyTxHash:'56'.repeat(32),feeTxHash:'78'.repeat(32),updatedAt:now});
      if (moved) state.cards.push({...moved,ownerUserId:wallet,ownerWalletKey:wallet});
      return apiResponse(route,{listing:{...listingItem},card:moved});
    }
    if (method==='GET'&&path==='/api/market/orders/mine') {
      const items=state.listings.map(item=>({
        ...item,role:item.sellerWalletKey===wallet?'seller':item.buyerWalletKey===wallet?'buyer':null,
      })).filter(item=>item.role);
      return apiResponse(route,{items:structuredClone(items),nextCursor:null});
    }
    if (method==='GET'&&path==='/api/chests/me') return apiResponse(route,{freeChests:state.freeChests || []});
    if (method==='GET'&&path.startsWith('/api/team/')) return apiResponse(route,state.team||null);
    if (method==='POST'&&path==='/api/referral/attribution') return apiResponse(route,{bound:true,referrerId:body.ref});
    if (method==='POST'&&path==='/api/cards/claim-newbie') {
      state.newbie.newbieClaimed=true;
      return apiResponse(route,{claimed:true});
    }
    if (method==='POST'&&path==='/api/chests/starter') {
      state.freeChests=[activeChest()];
      return apiResponse(route,{created:true,chests:state.freeChests});
    }
    if (method==='POST'&&path==='/api/chests/ch_123456789abc/assist') {
      if (state.assistError) return apiResponse(route,{code:state.assistError},400);
      return apiResponse(route,{chest:{chestId:'ch_123456789abc',status:'ACTIVE'}});
    }
    if (method==='GET'&&path==='/api/me/notifications') return apiResponse(route,{tgUserId:null,settlementPush:false});
    if (method==='POST'&&path==='/api/wallet/signing-review') {
      state.signingActions.push(body.action);
      if (body.action==='presale') {
        const order=state.orders.find(item=>item.orderId===body.refId);
        Object.assign(order,{status:'COMPLETED',inboundTxHash:'90'.repeat(32),payoutTxHash:'91'.repeat(32),
          cardDeliveryStatus:'DONE'});
      }
      return apiResponse(route,{
        intentId:body.action==='presale'?'web17-pay:'+body.refId:'review_'+state.seq++,
        expiresAt:body.transaction.validUntil,
      });
    }
    throw Error('Unhandled candidate API '+method+' '+path);
  };
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(![origin,'https://api.a9.lat'].includes(url.origin)) return route.abort();
    const path=url.pathname;
    if(path.startsWith('/api/')) {
      if(request.method()==='OPTIONS') {
        return route.fulfill({status:204,headers:{
          'access-control-allow-origin':request.headers().origin||origin,
          'access-control-allow-credentials':'true',
          'access-control-allow-headers':'content-type,authorization,x-idempotency-key',
          'access-control-allow-methods':'GET,POST,PATCH,OPTIONS',
        }});
      }
      const body=request.postData()?JSON.parse(request.postData()):null;
      state.requests.push({method:request.method(),path,query:url.search,body,headers:request.headers()});
      try {return await responseFor(route,request.method(),path,url,body);}
      catch(error) {return apiResponse(route,{code:'TEST_UNHANDLED',message:error.message},500);}
    }
    if(path==='/__embed') {
      return route.fulfill({contentType:'text/html',body:
        `<!doctype html><iframe title="Embedded candidate" src="${origin}/?lang=en&theme=dark#/market" style="width:100%;height:100%;border:0"></iframe>`});
    }
    if(path==='/wallet.js') {
      return route.fulfill({contentType:'text/javascript',body:
        'export function walletProvider(onChange){let account;return {'+
        'async connect(payload){const r=await window.candidateConnect(payload);account=r.account;onChange?.(account);return r},'+
        'current:()=>account,send:tx=>window.candidateSend(tx),'+
        'async disconnect(){account=null;onChange?.(null)}}}'});
    }
    const name=path==='/'?'index.html':path.slice(1);
    try {return route.fulfill({contentType:mime[name.split('.').at(-1)]||'application/octet-stream',body:await built(name)});}
    catch {return route.abort();}
  });
  let view=page;
  if (embedded) {
    await page.goto(origin+'/__embed');
    await page.waitForFunction(origin=>[...document.querySelectorAll('iframe')].some(frame=>
      frame.contentWindow?.location.href.startsWith(origin+'/?')),origin);
    view=page.frames().find(frame=>frame.url().startsWith(origin+'/?'));
    await view.waitForLoadState();
  } else if (!deferNavigation) await page.goto(origin+'/?lang=en&theme=dark#/market');
  const button=name=>view.getByRole('button',{name,exact:true});
  const login=async()=>{
    try {await view.locator('[data-chest]').first().waitFor();}
    catch (error) {
      throw new Error('Candidate market did not load: '+JSON.stringify({
        text:(await view.locator('body').innerText()).slice(0,500),
        errors,requests:state.requests.map(item=>item.method+' '+item.path),
      }),{cause:error});
    }
    await view.locator('[data-wallet]').click();
    try {await view.locator('[data-wallet]').filter({hasText:/UQ[\w-]{2}…[\w-]{4}/}).waitFor();}
    catch (error) {
      throw new Error('Candidate wallet did not sign in: '+JSON.stringify({
        text:await view.locator('[data-wallet]').innerText(),message:await view.locator('.tx-status').innerText(),
        errors,requests:state.requests.map(item=>item.method+' '+item.path),
      }),{cause:error});
    }
  };
  const expectNoOverflow=async label=>{
    assert.equal(await view.evaluate(()=>document.documentElement.scrollWidth<=innerWidth
      &&document.body.scrollWidth<=innerWidth),true,label);
  };
  return {page,view,state,errors,button,login,expectNoOverflow,origin};
}

function activeChest() {
  return {chestId:'ch_abcdef123456',status:'ACTIVE',labelZh:'免费青铜箱',labelEn:'Free Bronze',currentAssists:1,requiredAssists:3};
}

async function waitUntil(check,label,timeout=5000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {
    if (check()) return;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('Timed out waiting for '+label);
}

test('verifyOrder binds checkout verification to one channel and rejects stale proof',()=>{
  const raw=CHEST_MALL_CATALOG.chest_bronze;
  const sku={...raw,priceNano:BigInt(raw.priceNano),deliveryFeeNano:BigInt(raw.deliveryFeeNano),
    totalPayNano:BigInt(raw.totalPayNano),baseA9Raw:BigInt(raw.baseA9Raw),cardQuotaA9Raw:BigInt(raw.cardQuotaA9Raw)};
  const miniOnly=fixture({surface:'web',writeEnabled:true,channels:{web:false,mini:true}});
  assert.equal(verifyOrder(payableOrder(miniOnly,sku),sku,miniOnly.config,wallet,'mini').skuId,sku.skuId);
  assert.throws(()=>verifyOrder(payableOrder(miniOnly,sku),sku,miniOnly.config,wallet,'web'),/QUOTE_CHANGED/);

  const webOnly=fixture({surface:'mini',writeEnabled:true,channels:{web:true,mini:false}});
  assert.equal(verifyOrder(payableOrder(webOnly,sku),sku,webOnly.config,wallet,'web').skuId,sku.skuId);
  assert.throws(()=>verifyOrder(payableOrder(webOnly,sku),sku,webOnly.config,wallet,'mini'),/QUOTE_CHANGED/);

  const both=fixture({surface:'web',writeEnabled:true,channels:{web:true,mini:true}});
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'other'),/QUOTE_CHANGED/);
  both.config.syncedAt-=61000;
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'web'),/QUOTE_CHANGED/);
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'mini'),/QUOTE_CHANGED/);
});

test('full candidate web · stake, claims, chest, market, fusion, vault, language, theme and 320px layout',async t=>{
  const {page,state,errors,button,login,expectNoOverflow,origin}=
    await openCandidate(t,'web',{writeEnabled:true});
  await login();

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('select').first().waitFor();
  await page.locator('select').first().selectOption('qc_000000000101');
  await button('Review stake').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/1,000 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  try {await page.locator('.tx-status').filter({hasText:'Deposit and ticket confirmed'}).waitFor();}
  catch (error) {
    throw new Error('Stake submit did not confirm: '+JSON.stringify({
      status:await page.locator('.tx-status').innerText(),
      requests:state.requests.slice(-8).map(item=>item.method+' '+item.path),
      errors,
    }),{cause:error});
  }
  await button('Claim unlocked A9').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  await button('Exit early').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();

  await page.locator('header nav a[href="#/market"]').click();
  await page.locator('[data-chest="chest_bronze"]').click();
  await button('Create order').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/1\.05 GRAM/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Received · Cards issued'}).waitFor();

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=buy"]').click();
  await button('Reserve and review').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/Review both transfers/);
  assert.match(await page.locator('.tx-dialog').innerText(),/96 A9/);
  assert.match(await page.locator('.tx-dialog').innerText(),/4 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Trade completed'}).waitFor();

  await page.locator('.m-tabs a[href$="fusion"]').click();
  await button('Select first 10').click();
  await button('Review fusion').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/5 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  try {await page.locator('.tx-status').filter({hasText:'Verified and issued T2'}).waitFor();}
  catch (error) {
    throw new Error('Fusion submit did not confirm: '+JSON.stringify({
      status:await page.locator('.tx-status').innerText(),
      requests:state.requests.slice(-8).map(item=>item.method+' '+item.path),
      errors,
    }),{cause:error});
  }

  await page.locator('.fusion-result .moment-next').filter({hasText:/more eligible T2|Enough cards/}).waitFor();
  await page.locator('.fusion-result .primary').click();
  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=sell"]').click();
  const price=page.locator('.tx-list input').first();
  await price.fill('0.5');
  await button('Preview listing').first().click();
  await page.getByText('Enter at least 1 A9 with up to 9 decimal places.').waitFor();
  await price.fill('120.5');
  await button('Preview listing').first().click();
  await button('Confirm listing').click();
  await page.getByText('Listed',{exact:true}).waitFor();
  await page.locator('.m-subtabs a[href$="view=orders"]').click();
  await button('Cancel listing').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();

  await page.locator('header nav a[href="#/rewards"]').click();
  await page.getByRole('heading',{name:'My vault'}).waitFor();
  assert.match(await page.locator('.tx-list').innerText(),/Received · Cards issued/);
  assert.match(await page.locator('.tx-list').innerText(),/1,500 A9/);
  await button('I have not paid · Cancel').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();

  await page.locator('[data-action=language]').click();
  assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
  await page.getByRole('heading',{name:'我的金库'}).waitFor();
  await page.locator('[data-action=theme]').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  assert.match(page.url(),/lang=zh/);
  assert.match(page.url(),/theme=light/);

  await page.setViewportSize({width:320,height:568});
  for(const hash of ['#/market','#/market?tab=trade&view=buy','#/market?tab=fusion','#/rewards']){
    await page.goto(origin+'/'+hash);
    await page.locator('header').waitFor();
    await page.waitForTimeout(50);
    await expectNoOverflow('candidate '+hash+' at 320px');
  }
  await page.locator('header nav a[href="#/market"]').click();
  await page.locator('[data-chest="chest_bronze"]').click();
  const sheet=await page.locator('#modal .sheet').boundingBox();
  assert.ok(sheet&&sheet.x>=0&&sheet.x+sheet.width<=320.5,'candidate chest dialog fits 320px viewport');

  assert.deepEqual(state.signingActions,['stake','claim','early_exit','presale','card_market','card_fuse']);
  assert.equal(state.submissions.length,6);
  assert.ok(state.requests.some(item=>item.path==='/api/market/listings'&&item.method==='POST'));
  assert.ok(state.requests.some(item=>item.path.endsWith('/cancel')&&item.method==='POST'));
  assert.deepEqual(errors,[]);
});

test('candidate mini enables GRAM checkout with in-memory bearer and keeps safe exits independent',async t=>{
  const {view,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'mini',{writeEnabled:true,channels:{web:false,mini:true},viewport:{width:320,height:568}});
  await login();

  await view.locator('header nav a[href="#/round"]').click();
  await view.locator('select').first().waitFor();
  await view.locator('select').first().selectOption('qc_000000000101');
  await button('Review stake').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Deposit and ticket confirmed'}).waitFor();

  for (const name of ['Claim unlocked A9','Exit early']) {
    await button(name).click();
    await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
    await view.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  }

  await view.locator('header nav a[href="#/market"]').click();
  await view.locator('[data-chest="chest_bronze"]').click();
  await button('Create order').click();
  assert.match(await view.locator('.tx-dialog').innerText(),/1\.05 GRAM/);
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Received · Cards issued'}).waitFor();

  await view.locator('.m-tabs a[href$="trade"]').click();
  await view.locator('.m-subtabs a[href$="view=buy"]').click();
  await button('Reserve and review').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Trade completed'}).waitFor();

  await view.locator('.m-tabs a[href$="fusion"]').click();
  await button('Select first 10').click();
  await button('Review fusion').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Verified and issued T2'}).waitFor();

  assert.deepEqual(state.signingActions,['stake','claim','early_exit','presale','card_market','card_fuse']);
  assert.equal(state.submissions.length,6);
  const sessions=state.requests.filter(item=>item.method==='GET'&&item.path==='/api/auth/session');
  assert.ok(sessions.length>0);
  for (const request of sessions) {
    assert.equal(request.headers.authorization,'Bearer '+'ab'.repeat(32));
    assert.equal(request.headers.cookie,undefined);
  }
  const reviews=state.requests.filter(item=>item.method==='POST'&&item.path==='/api/wallet/signing-review');
  assert.ok(reviews.length>=6);
  for (const request of reviews) {
    assert.equal(request.headers.authorization,'Bearer '+'ab'.repeat(32));
    assert.equal(request.headers.cookie,undefined);
  }
  assert.deepEqual(await view.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  await expectNoOverflow('enabled mini vault at 320px');
  assert.deepEqual(errors,[]);
});

test('candidate mini keeps new payments read-only when the mini channel is closed, even if web is open',async t=>{
  const {page,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'mini',{writeEnabled:true,channels:{web:true,mini:false},viewport:{width:320,height:568}});
  await login();

  await page.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await page.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=buy"]').click();
  await page.getByText('View only. New transactions are unavailable.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);
  await page.getByText('qc_000000000301',{exact:true}).waitFor();

  await page.locator('.m-tabs a[href$="fusion"]').click();
  await page.getByText('View only. New transactions are unavailable.').first().waitFor();
  assert.equal(await button('Review fusion').count(),0);
  assert.equal(await button('Select first 10').count(),0);

  await page.locator('header nav a[href="#/rewards"]').click();
  await button('I have not paid · Cancel').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();

  await page.locator('[data-action=language]').click();
  assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
  assert.match(await page.getByRole('heading',{name:'我的金库'}).innerText(),/我的金库/);
  await page.locator('[data-action=theme]').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await expectNoOverflow('mini vault at 320px');

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('.tx-list').waitFor();
  state.tickets.push(structuredClone(state.exitTicket));
  await button('刷新状态').click();
  await button('普通领取').waitFor();
  await button('提前解押').waitFor();

  await button('普通领取').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'复核并打开钱包',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('claim'),'mini ordinary claim signing review');
  await page.locator('.tx-status').filter({hasText:'已向钱包提交'}).waitFor();

  await button('提前解押').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'复核并打开钱包',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('early_exit'),'mini early exit signing review');
  await page.locator('.tx-status').filter({hasText:'已向钱包提交'}).waitFor();

  assert.equal(state.submissions.length,2);
  assert.deepEqual(state.signingActions,['claim','early_exit']);
  assert.deepEqual(errors,[]);
});

test('candidate web cannot borrow an open mini channel and keeps records, cancellations and existing tickets working',async t=>{
  const {page,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'web',{writeEnabled:true,channels:{web:false,mini:true}});
  await login();

  await page.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await page.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.getByText('View only. New transactions are unavailable.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);
  await page.locator('.m-tabs a[href$="fusion"]').click();
  assert.equal(await button('Review fusion').count(),0);
  assert.equal(await button('Select first 10').count(),0);

  await page.locator('header nav a[href="#/rewards"]').click();
  await button('I have not paid · Cancel').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();
  await expectNoOverflow('disabled candidate vault');

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('.tx-list').first().waitFor();
  state.tickets.push(structuredClone(state.exitTicket));
  await button('Refresh').click();
  for (const name of ['Claim unlocked A9','Exit early']) {
    const before=state.signingActions.length;
    await button(name).click();
    await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
    await waitUntil(()=>state.signingActions.length===before+1,name+' signing review');
    await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  }
  assert.equal(state.submissions.length,2);
  assert.deepEqual(state.signingActions,['claim','early_exit']);
  assert.equal(state.requests.some(item=>item.method==='POST'&&[
    '/api/presale/intent','/api/cards/payment-intents','/api/market/listings','/api/cards/stake-intent',
  ].includes(item.path)),false,'disabled web must not open a new payment or stake intent');
  assert.deepEqual(errors,[]);
});

test('candidate web requires a top-level window for new payments while existing exits remain available',async t=>{
  const {page,view,state,errors,button,login}=
    await openCandidate(t,'web',{writeEnabled:true,channels:{web:true,mini:true},embedded:true});
  await login();

  await view.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await view.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await view.locator('.m-tabs a[href$="trade"]').click();
  await view.locator('.m-subtabs a[href$="view=buy"]').click();
  await view.getByText('View only. New transactions are unavailable.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);

  state.tickets.push(structuredClone(state.exitTicket));
  await view.locator('header nav a[href="#/round"]').click();
  await button('Claim unlocked A9').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('claim'),'embedded web ordinary claim');
  await view.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  assert.equal(state.signingActions.includes('presale'),false);
  assert.equal(state.signingActions.includes('card_market'),false);
  assert.deepEqual(errors,[]);
});


test('signed vault · true amounts, private display, tier detail and fusion route are read-only',async t=>{
  const {page,state,login,expectNoOverflow,errors}=await openCandidate(t,'web');
  await login();
  await page.locator('header nav a[href="#/rewards"]').click();
  const amount=page.locator('.member-amount');
  await amount.waitFor();
  assert.equal(await amount.innerText(),'1,100 A9');
  assert.equal(await page.locator('.member-dial b').textContent(),'100%');
  await page.locator('.member-wallet .privacy').click();
  assert.doesNotMatch(await amount.textContent(),/1,100/);
  assert.equal(await page.locator('.member-dial b').textContent(),'—');
  await page.locator('.member-wallet .privacy').click();
  assert.match(await amount.textContent(),/1,100/);
  const tiers=page.locator('.member-tier');
  await tiers.first().waitFor();
  assert.equal(await tiers.count(),5);
  assert.match(await tiers.first().textContent(),/Owned × 10/);
  assert.match(await tiers.last().textContent(),/None/);
  for(const width of [320,375,390,760,820,1380]){
    await page.setViewportSize({width,height:844});
    await expectNoOverflow('vault '+width);
    assert.equal(await tiers.evaluateAll(nodes=>new Set(nodes.map(n=>n.getBoundingClientRect().y)).size),1);
  }
  await tiers.first().click();
  await tiers.first().locator('.tier-detail').waitFor();
  await page.locator('.member-assets a[href="#/market?tab=fusion"]').click();
  await page.locator('.m-tabs a[aria-current][href$="tab=fusion"]').waitFor();
  assert.equal(state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · referral, assist, welcome claim and six chest shares stay separate from checkout',async t=>{
  const mini=surface==='mini';
  const {page,origin,state,errors,expectNoOverflow}=await openCandidate(t,surface,{
    deferNavigation:true,viewport:mini?{width:390,height:844}:{width:1380,height:900},
  });
  const calls=path=>state.requests.filter(r=>r.path===path);
  state.freeChests=[activeChest(),{...activeChest(),status:'READY',chestId:'ch_ffffffffffff'}];
  state.newbie={newbieClaimed:false,newbieQuota:{claimable:true,perUserCount:20}};
  const drops=structuredClone(CHEST_REFERRAL_CARD_REWARDS);
  drops.chest_bronze=[{tier:'T3',count:6}];
  state.config.questCards.chestReferralDrops=drops;
  await page.addInitScript(mini=>{
    window.shared=[];
    if (mini) window.Telegram={WebApp:{openTelegramLink:url=>shared.push(new URL(url).searchParams.get('url'))}};
    else Object.defineProperty(navigator,'share',{value:async ({url})=>shared.push(url)});
  },mini);
  await page.goto(origin+'/?lang=zh'+(mini?'#tgWebAppStartParam=assist_ch_123456789abc_ABC123':'#/rewards?chestId=ch_123456789abc&ref=ABC123'));
  await page.locator('.tx-vault').waitFor();
  assert.equal(state.requests.some(r=>r.method!=='GET'||!['/api/config','/api/rounds','/api/cards/supply-transparency','/api/auth/session'].includes(r.path)),false);
  await page.locator('[data-wallet]').click();
  await page.locator('.gift-banner.newbie').waitFor();
  const assist='/api/chests/ch_123456789abc/assist';
  await page.locator('.gift-banner.assist').waitFor();
  assert.deepEqual(calls('/api/referral/attribution').map(r=>r.body),[{ref:'ABC123'}]);
  assert.equal(calls(assist).length,0);
  await expectNoOverflow('assist card');
  await page.locator('.gift-banner.assist button').click();
  await page.locator('.gift-banner.assist').waitFor({state:'detached'});
  assert.deepEqual(calls(assist).map(r=>r.body),[{walletAddress:wallet}]);
  const share=page.locator('.tx-item .share-action');
  await share.waitFor();
  assert.equal(await share.count(),1);
  await share.click();
  assert.equal(await page.evaluate(()=>shared[0]),mini?'https://t.me/A9_TonBot?startapp=assist_ch_abcdef123456_CAND01':
    'https://a9.lat/#/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.evaluate(()=>location.hash='/round');
  await page.locator('[data-welcome] .newbie button').click();
  await waitUntil(()=>state.newbie.newbieClaimed,'gift claimed');
  await page.locator('.newbie').waitFor({state:'detached'});
  assert.equal(calls('/api/cards/claim-newbie').length,1);
  state.freeChests=[];
  await page.evaluate(()=>location.hash='/rewards');
  await page.locator('.gift-banner.starter button').click();
  await page.locator('.tx-item .share-action').waitFor();
  assert.equal(await page.locator('.gift-banner').count(),0);
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.drop-row').first().waitFor();
  assert.equal(await page.locator('.drop-row').count(),6);
  assert.equal(await page.locator('.drop-row strong').first().innerText(),'T3 × 6');
  await page.locator('.drop-row .share-action').first().click();
  await expectNoOverflow('team rewards');
  await page.evaluate(()=>location.hash='/market');
  await page.locator('.chest-offer').first().waitFor();
  assert.equal(await page.locator('.chest-offer').count(),6);
  // The supply read starts only on intersection. Finish it in this document
  // before changing documents, keeping requestfailed and HTTP errors observable.
  await page.locator('.supply').scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.endsWith('/api/cards/supply-transparency')));
  const bronze=page.locator('[data-sku="chest_bronze"]');
  assert.equal(await bronze.locator('.referral-strip strong').innerText(),'T3 × 6');
  await bronze.locator('.share-action').click();
  assert.equal(await page.locator('dialog[open]').count(),0);
  await bronze.locator('[data-chest]').click();
  await page.locator('dialog .share-action').click();
  assert.equal(await page.locator('dialog .referral-strip strong').innerText(),'T3 × 6');
  assert.deepEqual(await page.evaluate(()=>shared.slice(1)),Array(3).fill(mini?
    'https://t.me/A9_TonBot?startapp=shop_chest_bronze_CAND01':'https://a9.lat/#/market?sku=chest_bronze&ref=CAND01'));
  await expectNoOverflow('market shares');
  await page.goto(origin+'/?lang=en'+(mini?'#tgWebAppStartParam=shop_chest_bronze_CAND01':'#/market?sku=chest_bronze&ref=CAND01'));
  await page.locator('dialog[open] .referral-strip').waitFor();
  assert.equal(calls('/api/referral/attribution').length,1);
  assert.equal(calls('/api/presale/intent').length+state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

test('guest and signed-in links · safe copy fallback, inactive wallet, first referral and self guards',async t=>{
  const {page,state,origin,errors}=await openCandidate(t,'web',{deferNavigation:true,viewport:{width:390,height:844}});
  state.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  state.assistError='WALLET_NOT_ACTIVE';
  state.freeChests=[activeChest()];
  state.newbie={newbieClaimed:false,newbieQuota:{claimable:false,perUserCount:20,remainingCount:1}};
  await page.goto(origin+'/?lang=zh#/team?ref=FIRST1');
  await page.locator('.drop-row').first().waitFor();
  const publicOnly=state.requests.filter(r=>!['/api/cards/supply-transparency','/api/auth/session'].includes(r.path));
  assert.deepEqual([...new Set(publicOnly.map(r=>r.path))].sort(),['/api/config','/api/rounds']);
  assert.ok(state.requests.every(r=>r.method==='GET' && !r.headers.authorization && !r.headers.cookie));
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'share',{value:undefined});
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value;}}});
    location.hash='/rewards?chestId=ch_123456789abc&ref=SECOND';
  });
  await page.locator('.tx-vault [data-connect]').click();
  await page.locator('.gift-banner.assist button').click();
  await page.locator('.tx-status').filter({hasText:'激活 TON 主网钱包'}).waitFor();
  await page.locator('.tx-item .share-action').click();
  assert.equal(await page.evaluate(()=>window.copied),'https://a9.lat/#/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.evaluate(()=>location.hash='/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.locator('.gift-banner.assist').waitFor({state:'detached'});
  await page.locator('.member-tier').first().waitFor();
  assert.equal(await page.locator('.gift-banner.newbie').count(),0);
  assert.deepEqual(state.requests.filter(r=>r.path==='/api/referral/attribution').map(r=>r.body),[{ref:'FIRST1'}]);
  assert.equal(state.requests.filter(r=>r.path.endsWith('/assist')).length,1);
  assert.equal(state.submissions.length,0);
  // Chromium reports the intentional HTTP 400 for an inactive TON wallet.
  assert.deepEqual(errors.filter(line=>!/^Failed to load resource: .*status of 400\b/.test(line)),[]);
});

test('Mini vault · localized free chest progress and a single missing Telegram identity hint',async t=>{
  const {page,state,login,errors,expectNoOverflow}=await openCandidate(t,'mini');
  state.freeChests=['ACTIVE','LOCKED','READY','OPENED','EXPIRED','UNRECOGNIZED'].map((status,index)=>({
    ...activeChest(),status,chestId:'ch_'+String(index).padStart(12,'0'),
  }));
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  for (const zh of [false,true]) {
    if (zh) await page.locator('[data-action=language]').click();
    const free=page.locator('.tx-block').filter({has:page.getByRole('heading',{name:zh?'免费宝箱与助力':'Free chests and assists'})});
    const alerts=page.locator('.tx-block').filter({has:page.getByRole('heading',{name:zh?'结算通知':'Settlement alerts'})});
    await free.locator('.tx-item').last().waitFor();
    await alerts.locator('p').filter({hasText:'a9.lat'}).waitFor();
    await alerts.locator('p').filter({hasText:/Loading|正在读取/}).waitFor({state:'detached'});
    const labels=zh?['进行中','待解锁','可开启','已开启','已过期','状态待核实']:
      ['In progress','Locked','Ready to open','Opened','Expired','Status unavailable'];
    assert.deepEqual(await free.locator('.tx-item .bill-row:first-child strong').allTextContents(),
      labels.map(label=>label+' · 1/3'));
    assert.equal(await free.locator('.tx-item .share-action').count(),1);
    assert.equal(await free.getByRole('button',{name:zh?'开箱':'Open',exact:true}).count(),1);
    assert.deepEqual(await alerts.locator('p').allTextContents(),[zh?
      '请在 Telegram 内重新打开 A9 以开启通知与支付，或改用网页版 a9.lat。':
      'Reopen A9 in Telegram to enable alerts and payments, or use a9.lat in your browser.']);
    await expectNoOverflow('free chest labels');
  }
  assert.equal(state.requests.some(r=>r.method==='POST'&&!r.path.startsWith('/api/auth/')),false);
  assert.deepEqual(errors,[]);
});

for(const surface of ['web','mini']) test('V4 · '+surface+' · verified receipt, reduced motion, private poster export and safe return',async t=>{
  const {page,state,origin,login,button,errors,expectNoOverflow}=await openCandidate(t,surface);
  state.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  Object.assign(state.orders[0],{status:'PAYOUT_SENT',inboundTxHash:'92'.repeat(32)});
  await login();
  const go=path=>page.evaluate(p=>location.hash='/'+p,path);
  await go('rewards');
  await page.locator('.delivery-steps li:nth-child(2)[aria-current=step]').first().waitFor();
  assert.equal(await page.locator('.moment').count(),0);
  Object.assign(state.orders[0],{status:'COMPLETED',cardDeliveryStatus:'DONE',
    payoutTxHash:'94'.repeat(32),issuedCards:[{tier:'T2'},{tier:'T2'},{tier:'T2'}]});
  await button('Refresh records').click();
  const popup=page.locator('.delivery[open]');
  await popup.waitFor();
  assert.match(await popup.innerText(),/T2 × 3/);
  assert.equal(await popup.locator('.moment-bot').getAttribute('href'),'https://t.me/A9_TonBot');
  assert.equal(await popup.locator('.moment-art').evaluate(el=>el.getAnimations({subtree:true}).length),0);
  assert.equal(await popup.locator('.moment-card').count(),3);
  await expectNoOverflow('delivery');
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'canShare',{value:({files})=>files.length===1});
    Object.defineProperty(navigator,'share',{value:async({files})=>{window.sharedPNG=files[0].type;}});
  });
  const poster=page.locator('dialog.poster[open]');
  await popup.locator('.make-poster').click();
  await poster.waitFor({timeout:15000});
  assert.deepEqual(await poster.locator('canvas').evaluate(c=>[c.width,c.height]),[1080,1440]);
  await poster.locator('button.btn').click();
  assert.equal(await page.evaluate(()=>window.sharedPNG),'image/png');
  const [download]=await Promise.all([page.waitForEvent('download'),poster.locator('a[download]').click()]);
  const png=await readFile(await download.path());
  assert.equal(download.suggestedFilename(),'A9-bronze-CAND01.png');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1080,1440]);
  await poster.locator('.moment-close').click();
  await popup.locator('.moment-close').click();
  await button('Refresh records').click();
  await page.locator('.delivery-steps li:nth-child(3)[aria-current=step]').first().waitFor();
  assert.equal(await page.locator('dialog.moment[open]').count(),0);
  await go('team');
  await page.locator('.make-poster').click();
  await poster.waitFor({timeout:15000});
  await expectNoOverflow('invite poster');
  await poster.locator('.moment-close').click();
  await go('round?practice=1');
  await page.locator('#modal[open] .practice').waitFor();
  assert.equal(new URL(page.url()).origin,origin);
  assert.equal(state.submissions.length+state.signingActions.length,0);
  assert.deepEqual(errors,[]);
});

test('V4 · supply is a separate anonymous read, optional and shared between renders',async t=>{
  const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
    tradable:true,maxSupply:100,mintedCount:89,reservedCount:4,remainingCount:11,availableCount:7}));
  pools[0]={...pools[0],reservedCount:0,availableCount:11};
  pools[1]={...pools[1],reservedCount:1,availableCount:10};
  const supply={migrationRequired:false,batch:{batchId:'batch_1'},pools,conservation:{
    tradableMaxSupplyCards:500,tradableOriginalMintedCards:445,tradableRemainingCards:55}};
  const {page,state,errors}=await openCandidate(t,'web',{supply});
  const reads=()=>state.requests.filter(r=>r.path==='/api/cards/supply-transparency');
  const panel=page.locator('.supply');
  await panel.scrollIntoViewIfNeeded();
  await panel.locator('progress').first().waitFor();
  assert.equal(await panel.locator('progress[value="7"][max="100"]').count(),3);
  assert.equal(await panel.locator('.low em').count(),4);
  assert.equal(await panel.locator('.low progress[value="10"]').count(),1);
  const colors=()=>panel.locator('progress').evaluateAll(bars=>bars.map(bar=>getComputedStyle(bar).getPropertyValue('--stock').trim()));
  for(const low of ['#ffb64e','#994305']) {
    assert.deepEqual(await colors(),['#31f92e',low,low,low,low]);
    await page.locator('header [data-action=theme]').click();
    await panel.locator('progress').first().waitFor();
  }
  const before=reads().length;
  assert.ok(before>=1 && reads().every(r=>r.method==='GET'&&!r.headers.authorization&&!r.headers.cookie&&!r.headers.referer));
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.tx-squad').waitFor();
  await page.evaluate(()=>location.hash='/market');
  await panel.scrollIntoViewIfNeeded();
  await panel.locator('progress').first().waitFor();
  assert.equal(reads().length,before);
  for (const response of [{migrationRequired:true},{...supply,stale:true,degraded:true,ageSec:18}]) {
    state.supply=response;
    await page.reload();
    await panel.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.endsWith('/api/cards/supply-transparency')));
    assert.equal(await panel.innerText(),'');
    assert.equal(await page.locator('[data-chest]').count(),6);
  }
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · genesis proof reuses the public read, copy and explorer',async t=>{
  const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
    tradable:true,maxSupply:100,mintedCount:0,reservedCount:0,remainingCount:100,availableCount:100}));
  const anchor={anchorKind:'GENESIS_CAP_COMMITMENT',batchId:'batch_1',snapshotSeq:0,roundId:null,
    merkleRoot:'0'.repeat(64),anchoredAt:100,chainTxHash:'a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f',
    anchorAddress:'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv',
    payloadSha256:'8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05'};
  const supply={migrationRequired:false,batch:{batchId:'batch_1'},pools,anchors:[anchor],conservation:{
    tradableMaxSupplyCards:500,tradableOriginalMintedCards:0,tradableRemainingCards:500}};
  const {page,state,errors,origin,expectNoOverflow}=await openCandidate(t,surface,{supply,deferNavigation:true});
  Object.assign(state.config.contracts,{roundController:'EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J',
    jettonMaster:'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT',adminRenounced:true});
  for(const round of state.rounds) round.controller=state.config.contracts.roundController;
  await page.goto(origin+'/?lang=en&theme=dark#/round');
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>window.copied=text}}));
  const proof=page.locator('dialog .verify-project .genesis');
  for (const label of ['Genesis issuance cap','创世发行上限']) {
    assert.equal(await page.locator('main .verify-project').count(),0);
    await page.locator('.links [data-action=about]').click();
    await proof.locator('[data-match=true]').waitFor();
    await proof.waitFor();
    assert.ok((await proof.innerText()).includes(label+' · batch_1'));
    assert.equal(await proof.locator('a').getAttribute('href'),'https://tonviewer.com/transaction/'+anchor.chainTxHash);
    for (const id of [anchor.payloadSha256,anchor.chainTxHash]) {
      await proof.locator('[data-copy-ref="'+id+'"]').click();
      assert.equal(await page.evaluate(()=>window.copied),id);
    }
    await expectNoOverflow('genesis');
    await page.keyboard.press('Escape');
    if (label.startsWith('Genesis')) {
      await page.locator('header [data-action=theme]').first().click();
      await page.locator('[data-action=language]').first().click();
    }
  }
  assert.equal(state.requests.filter(r=>r.path==='/api/cards/supply-transparency').length,1);
  assert.deepEqual(errors,[]);
});

test('V4 · private reads, exact balance privacy, squad guidance and copying the full original stake ID without submission',async t=>{
  const {page,state,login,errors,expectNoOverflow}=await openCandidate(t,'web',{viewport:{width:390,height:844}});
  const go=route=>page.evaluate(p=>location.hash='/'+p,route);
  const id='qsi_123456789abc';
  state.balance='112345678912';
  state.team={name:'My squad',teamId:'A9-SQUAD-01',bindStatus:'VERIFYING',captainWallet:wallet,memberCount:3};
  state.pendingStakeIntents=[{intentId:id,walletKey:wallet,roundId:2,totalFaceRaw:'1000000000000',reconciliationStatus:'PENDING'}];
  await login();
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>window.copied=text}}));
  await go('team');
  const profile=page.locator('.member-squad');
  await profile.getByText('Admin check pending',{exact:true}).waitFor();
  assert.doesNotMatch(await profile.innerText(),/VERIFYING/);
  const join=page.locator('form[aria-label="Join squad"] input[name=teamId]');
  await join.fill(' A9- \tSQUAD- 01 ');
  assert.equal(await join.inputValue(),state.team.teamId);
  assert.equal(await page.locator('form:has([name=tgChatId]) [name=teamId]').inputValue(),state.team.teamId);
  assert.match(await page.locator('#guide-tgChatId').innerText(),/@A9_TonBot.*-100/);
  for(const width of [320,390,820,1380]){
    await page.setViewportSize({width,height:844});
    await expectNoOverflow('squad form at '+width);
    const crest=await profile.locator('.crest').boundingBox();
    const copy=await profile.locator('[data-copy-ref]').boundingBox();
    assert.ok(crest.y+crest.height<=copy.y,'squad ID must stay clear of the emblem');
  }
  await page.setViewportSize({width:390,height:844});
  const gate=Promise.withResolvers();
  state.balanceGate=gate.promise;
  await go('rewards');
  const skeleton=page.locator('.member-wallet .loading-sheen');
  await skeleton.waitFor();
  assert.equal(await skeleton.evaluate(node=>getComputedStyle(node,'::after').animationName),'none');
  gate.resolve();
  const amount=page.locator('.member-amount');
  await amount.waitFor();
  assert.match(await amount.textContent(),/≈112\.34 A9/);
  assert.equal(await amount.getAttribute('title'),'112.345678912 A9');
  await page.locator('.member-wallet .privacy').click();
  for(const attr of ['title','aria-label','tabindex'])assert.equal(await amount.getAttribute(attr),null);
  assert.doesNotMatch(await page.locator('.member-wallet').innerHTML(),/112\.34/);
  await go('round');
  const copy=page.locator('[data-copy-ref="'+id+'"]');
  await copy.waitFor();
  assert.equal(await copy.locator('..').locator('b').innerText(),'qsi_12…789abc');
  await copy.click();
  assert.equal(await page.evaluate(()=>window.copied),id);
  await go('market?tab=fusion');
  await page.locator('.fusion-hint').waitFor();
  assert.match(await page.locator('.fusion-hint').innerText(),/3 cards.*10×/);
  assert.deepEqual(state.signingActions,[]);
  assert.deepEqual(errors,[]);
});

test('verified pre-round keeps inventory recovery and skips the unused portfolio, team and market stay separate',async t=>{
  const {page,state,login,errors,origin}=await openCandidate(t,'web',{deferNavigation:true});
  state.config.poolState.currentRoundId=0;
  state.rounds=[];
  await page.goto(origin+'/?lang=en#/market');
  await login();
  const privatePaths=()=>state.requests.map(r=>r.path).filter(p=>/^\/api\/(user\/|team\/|market\/listings|cards\/mine)/.test(p));
  state.requests.length=0;
  await page.evaluate(()=>location.hash='/market?tab=invalid');
  await page.locator('[data-chest]').first().waitFor();
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.member-squad .bill-row').first().waitFor();
  assert.equal(privatePaths().length,1);
  assert.ok(privatePaths()[0].startsWith('/api/team/'));
  state.requests.length=0;
  state.pendingStakeIntents=[{intentId:'qsi_123456789abc',walletKey:wallet,roundId:1,totalFaceRaw:'1000000000',reconciliationStatus:'PENDING'}];
  await page.evaluate(()=>location.hash='/round');
  await page.locator('[data-copy-ref="qsi_123456789abc"]').waitFor();
  assert.deepEqual(privatePaths(),['/api/cards/mine']);
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · repaint keeps unsent drafts, selection and scroll only in this view',async t=>{
  const {page,state,login,expectNoOverflow,errors}=await openCandidate(t,surface,{channels:{web:true,mini:true},viewport:{width:390,height:844}});
  await login();
  const go=p=>page.evaluate(p=>location.hash='/'+p,p);
  await go('team');
  const first=page.locator('input[name=teamId]').first();
  const second=page.locator('input[name=teamId]').last();
  await second.fill('Captain');
  await first.fill('Member');
  await first.evaluate(n=>n.setSelectionRange(1,4));
  const action=name=>page.locator('#header [data-action='+name+']');
  for(const width of [320,375,390,760,1380]){
    await page.setViewportSize({width,height:844});
    for(const lang of ['zh-CN','en']){
      await first.evaluate(n=>n.scrollIntoView({block:'center'}));
      await action('language').click();
      assert.equal(await page.locator('html').getAttribute('lang'),lang);
      for(const theme of ['light','dark']){
        await action('theme').click();
        assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
        assert.deepEqual(await first.evaluate(n=>[n.value,n.selectionStart,n.selectionEnd,n===document.activeElement,
          n.getBoundingClientRect().bottom>0 && n.getBoundingClientRect().top<innerHeight]),['Member',1,4,true,true]);
        assert.equal(await second.inputValue(),'Captain');
        await expectNoOverflow(surface+' '+width+' '+lang+' '+theme);
        if(process.env.A9_UX_SHOTS) await page.screenshot({path:join(process.env.A9_UX_SHOTS,[surface,width,lang,theme].join('-')+'.png')});
      }
    }
  }
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/user/')).length,0);
  await go('market?tab=trade&view=sell');
  const price=page.locator('input[inputmode=decimal]').first();
  await price.fill('3.17');
  await action('language').click();
  assert.equal(await price.inputValue(),'3.17');
  await go('team');
  assert.equal(await first.inputValue(),'');
  await go('rewards');
  await page.locator('.member-amount').waitFor();
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/user/')).at(-1).query,'?view=balance');
  await go('round');
  await waitUntil(()=>state.requests.some(r=>r.path.startsWith('/api/user/')&&r.query.includes('view=tickets')),'ticket projection');
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
