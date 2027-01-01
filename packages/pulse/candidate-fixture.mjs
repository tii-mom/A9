import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildV15ConfigPayload,mapV15RoundDetail} from '../../backend/src/v15-indexer.mjs';
import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS,FUSION_RECIPES,QUEST_CARD_TIERS} from '../../backend/src/quest-card-engine.mjs';
import {pinnedTicketAddress,pinnedWalletAddress} from '../../backend/src/v175/address.mjs';
import {transactions} from './transactions.mjs';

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
  Object.assign(config,{p0UsdE8:'116000',targetMultiplierBps:15000,estimatedTargetPriceUsdE8:'174000'});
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
    cardQuotaA9Raw:sku.blindRewards?null:String(sku.cardQuotaA9Raw),tonNano:String(sku.priceNano),
    deliveryFeeNano:String(sku.deliveryFeeNano),refundPolicyVersion:'return-gas-minimum-v1',
    refundFeeNano:'30000000',userFaultFeeNano:null,openMode:'INSTANT',quoteState:'LOCKED',
    paymentAvailable:true,checkoutQuoteVersion:2,chestRewardVersion:sku.chestRewardVersion,
    ...(sku.blindRewards?{blindReward:null,bonusRolled:false}:{}),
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

async function openCandidate(t,surface,{writeEnabled=true,viewport,channels={},embedded=false,deferNavigation=false,supply,source,motion='reduce',density=1,hasTouch=surface==='mini',engine=chromium}={}) {
  const dir=await mkdtemp(join(tmpdir(),'a9-candidate-ui-'));
  const out=join(dir,surface);
  const browser=await engine.launch(engine.name()==='chromium'?{
    executablePath:process.env.A9_CHROMIUM_EXECUTABLE,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
  }:{});
  t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
  if(!source) await transactions({out,surface});
  const origin=surface==='web'?'https://a9.lat':'https://app.a9.lat';
  const page=await browser.newPage({
    viewport:viewport||(surface==='web'?{width:1280,height:900}:{width:320,height:568}),
    hasTouch,serviceWorkers:'block',reducedMotion:motion,deviceScaleFactor:density,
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
  const built=async name=>readFile(join(source||out,name));
  const responseFor=async(route,method,path,url,body)=>{
    const now=Math.floor(Date.now()/1000);
    if (method==='GET'&&path==='/api/cards/supply-transparency') return apiResponse(route,state.supply || null);
    if (method==='GET'&&path==='/api/config') {await state.configGate;return apiResponse(route,state.config);}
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
    if (method==='POST'&&path==='/api/auth/logout') return apiResponse(route,{revoked:true,transport:surface==='mini'?'bearer':'cookie'});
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
        gramNano:state.gramNano??null,gramBalanceAvailable:state.gramNano!=null,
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
    if (method==='GET' && ['/api/cards/activity','/api/cards/chain-activity'].includes(path) && url.searchParams.get('view')==='ledger')
      return apiResponse(route,{walletKey:wallet,items:state.ledger||[],nextCursor:null});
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
    if (method==='GET'&&path.startsWith('/api/presale/delivery/')) {
      return apiResponse(route,structuredClone(state.orders.find(o=>o.orderId===path.split('/').at(-1))));
    }
    if (method==='GET'&&path===('/api/presale/orders/'+encodeURIComponent(wallet))) {
      return apiResponse(route,structuredClone(state.orders));
    }
    if (method==='POST'&&/^\/api\/presale\/orders\/[a-f0-9]{32}\/cancel$/.test(path)) {
      const id=path.split('/')[4],order=state.orders.find(item=>item.orderId===id);
      // The Worker closes both unpaid cancellations and timeouts as EXPIRED.
      order.status='EXPIRED';
      return apiResponse(route,order);
    }
    if (method==='POST'&&path==='/api/presale/intent') {
      const sku=state.config.chestMall.skus.find(item=>item.skuId===body.skuId);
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
      // Keep legacy one-page fixtures unchanged unless this test opts into pagination.
      const pageSize=state.listingsPageSize;
      if(!pageSize)return apiResponse(route,{items:structuredClone(state.listings.filter(item=>item.status==='OPEN')),nextCursor:null});
      const tier=url.searchParams.get('tier');
      const offset=Number(url.searchParams.get('cursor')||0);
      const items=state.listings.filter(item=>item.status==='OPEN'&&(!tier||item.tier===tier))
        .sort((a,b)=>BigInt(a.askA9Raw)<BigInt(b.askA9Raw)?-1:BigInt(a.askA9Raw)>BigInt(b.askA9Raw)?1:
          a.createdAt-b.createdAt||a.listingId.localeCompare(b.listingId));
      if(url.searchParams.get('view')==='floors'){
        const floorByTier=Object.fromEntries(Object.keys(QUEST_CARD_TIERS).map(tier=>
          [tier,{floorA9Raw:items.find(item=>item.tier===tier)?.askA9Raw??null}]));
        return apiResponse(route,{floorByTier});
      }
      await state.listingsReadGate?.(tier,offset);
      return apiResponse(route,{items:structuredClone(items.slice(offset,offset+pageSize)),
        nextCursor:offset+pageSize<items.length?String(offset+pageSize):null});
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
      if(state.claimed) return apiResponse(route,{alreadyClaimed:true,claimed:false});
      const cards=Array.from({length:20},(_,i)=>card('qc_'+String(1000+i).padStart(12,'0'),'T1',wallet,
        {tradable:false,sourceKind:'NEWBIE_FREE'}));
      state.cards.push(...cards);
      return apiResponse(route,{claimed:true,count:cards.length,cards});
    }
    if (method==='POST'&&path==='/api/chests/starter') {
      state.freeChests=state.starter||[activeChest()];
      return apiResponse(route,{created:true,chests:state.freeChests});
    }
    if(method==='POST'&&path==='/api/chests/ch_000000000011/open') {
      if(state.blockOpen) return apiResponse(route,{code:'CHEST_OPEN_DISABLED'},403);
      const [chest,nextUnlocked]=state.freeChests;
      chest.status='OPENED';
      nextUnlocked.status='ACTIVE';
      const issuedCards=[12,13].map(i=>card('qc_0000000088'+i,'T1',wallet,{tradable:false,fusable:false,sourceKind:'FREE_CHEST'}));
      state.cards.push(...issuedCards);
      return apiResponse(route,{chest,nextUnlocked,issuedCards,rewardA9Raw:state.starterReward??'0',destination:'QUEST_CARDS'});
    }
    if (method==='POST'&&path==='/api/chests/ch_123456789abc/assist') {
      if (state.assistError) return apiResponse(route,{code:state.assistError},400);
      return apiResponse(route,{chest:{chestId:'ch_123456789abc',status:'ACTIVE'}});
    }
    if (method==='GET'&&path==='/api/me/notifications') return apiResponse(route,state.notifications||{tgUserId:null,settlementPush:false});
    if (method==='POST'&&path==='/api/wallet/signing-review') {
      state.signingActions.push(body.action);
      if (body.action==='presale') {
        const order=state.orders.find(item=>item.orderId===body.refId);
        Object.assign(order,{status:'COMPLETED',inboundTxHash:'90'.repeat(32),payoutTxHash:'91'.repeat(32),
          paymentAvailable:false,cardDeliveryStatus:'DONE',issuedCards:Array.from({length:3},()=>({tier:'T2'}))});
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
    // WebKit also sends local image handles through the route interceptor.
    // Let only this page's own in-memory images resolve, never an HTTP URL.
    if(url.protocol==='blob:' && request.url().startsWith('blob:'+origin+'/')) return route.continue();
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

export {wallet, team, card, fixture, payableOrder, openCandidate, activeChest, seller, skus};
