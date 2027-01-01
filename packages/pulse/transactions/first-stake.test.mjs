import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fixture,openCandidate,wallet,seller} from '../candidate-fixture.mjs';
import {pinnedWalletAddress,pinnedTicketAddress} from '../../../backend/src/v175/address.mjs';
import {stakeClock,firstStakeTerms,changedCards} from './first-stake.js';
import {windowOpen} from './round.js';
import {sampleCards} from './preselection-store.js';
const {chromium,webkit}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');
const evidence=process.env.A9_STAKE_EVIDENCE;
const digest=s=>createHash('sha256').update(s).digest('hex');

test('first-round time never moves backwards or grants an unverified target',()=>{
  const state=fixture({surface:'web',writeEnabled:true});
  const r={...state.rounds.at(-1),roundId:1},clock=stakeClock(r);
  assert.equal(firstStakeTerms(state.config,r,'web'),true);
  assert.equal(firstStakeTerms(state.config,{...r,targetLocked:false},'web'),false);
  assert.equal(firstStakeTerms(state.config,{...r,earlyCloseAt:r.earlyCloseAt+1},'web'),false);
  assert.equal(firstStakeTerms(state.config,{...r,observationStart:r.stakeCloseAt+1},'web'),false);
  assert.equal(firstStakeTerms(state.config,{...r,stopLoss:{earlyBurnBps:501}},'web'),false);
  assert.equal(firstStakeTerms(state.config,{...r,secondsRemaining:999999},'web'),false);
  assert.equal(firstStakeTerms({...state.config,syncedAt:r.updatedAt-60001},r,'web'),false);
  assert.equal(clock.sync({...r,updatedAt:r.updatedAt-1000},performance.now()),false);
  assert.equal(clock.sync(r,performance.now()-16000),false);
  const newer={...r,updatedAt:r.updatedAt+3000,chainReadAt:r.chainReadAt+3000};
  assert.ok(clock.sync(newer,performance.now()));
  assert.equal(clock.sync(r,performance.now()),false);
  assert.ok(clock.seconds()>=newer.updatedAt/1000);
});

test('A9-26 · show every conflicted card ID even when an identical tier is available',()=>{
  const [a,b,c,d]=fixture({surface:'web',writeEnabled:true}).cards;
  const messages=changedCards([a,b,c],[{...a,status:'LISTED'},b,b,d],()=>true,(_,en)=>en);
  for(const [item,reason] of [[a,'Listed'],[b,'Duplicate ID'],[c,'Transferred or missing']])
    assert.ok(messages.includes(item.cardId+' · '+reason));
  assert.ok(!messages.includes(d.cardId));
});

test('A9-08 · trusted opening, time spent on the previous screen, 31/30/0 seconds and observation',()=>{
  const r={...fixture({surface:'web',writeEnabled:true}).rounds.at(-1),roundId:1};
  assert.equal(windowOpen(r,r.stakeOpenAt-1),false);
  assert.equal(windowOpen(r,r.stakeOpenAt),true);
  assert.equal(windowOpen(r,r.stakeCloseAt-31),true);
  assert.equal(windowOpen(r,r.stakeCloseAt-30),false);
  assert.equal(windowOpen(r,r.stakeCloseAt),false);
  assert.equal(windowOpen({...r,state:'OBSERVING'},r.stakeCloseAt-31),false);
  const clock=stakeClock({...r,updatedAt:(r.stakeCloseAt-31)*1000},performance.now()-1200);
  assert.equal(windowOpen(r,clock.seconds()),false);
});

test('A9-08 · local dates ±1 year cannot change the opening or rescue an expired chain read',t=>{
  const r={...fixture({surface:'web',writeEnabled:true}).rounds.at(-1),roundId:1};
  const at=r.updatedAt, day=86400000;
  t.mock.method(Date,'now',()=>at+365*day);
  const clock=stakeClock(r);
  assert.ok(windowOpen(r,clock.seconds()));
  assert.ok(clock.milliseconds() >= at && clock.milliseconds() < at+1000);
  Date.now.mock.mockImplementation(()=>at-365*day);
  assert.ok(windowOpen(r,clock.seconds()));
  assert.equal(clock.sync({...r,chainReadAt:at-15000},performance.now()),false);
  assert.equal(stakeClock({...r,updatedAt:null}).sync(r,performance.now()),false);
  assert.ok(Number.isNaN(stakeClock(r,performance.now()+1000).milliseconds()));
});

for (const [surface,engine] of [['web',chromium],['mini',webkit]]) test(surface+' '+engine.name()+' · first-round review uses authenticated reads and original confirmation',async t=>{
  const viewport=surface==='web'?{width:390,height:844}:{width:356,height:730};
  const source=process.env.A9_STAKE_BUILD && join(process.env.A9_STAKE_BUILD,'publish',surface==='web'?'A9-first':'Mini');
  const {page:p,origin,state:s,button,login,errors,expectNoOverflow}=await openCandidate(t,surface,{
    engine,viewport,channels:{web:true,mini:true},deferNavigation:true,source,
  });
  const jettonWallet=await pinnedWalletAddress({owner:wallet,jettonMaster:s.config.contracts.jettonMaster});
  const ticketAddress=await pinnedTicketAddress({owner:wallet,rc:s.config.contracts.roundController,roundId:1});
  const original=structuredClone(s.cards);
  const card=original[0], card2=original[2], plan=[card,card2];
  const current=s.rounds.at(-1), now=()=>Math.floor(Date.now()/1000),start=now()-300;
  s.config.poolState.currentRoundId=1;
  s.gramNano='2000000000';
  s.tickets=[];
  const opened=()=>{
    const at=now(),close=start+86400;
    return {...current,roundId:1,stakeOpenAt:start,stakeCloseAt:close,observationStart:close,
      earlyCloseAt:start+s.config.earlyWindowSeconds,secondsRemaining:close-at,updatedAt:at*1000,chainReadAt:at*1000-1000};
  };
  s.rounds=[opened()];
  let drift='',verification='pending',checks=0,attempts=0,reviewReads=0,reserves=0;
  const respond=(route,data,status=200)=>route.fulfill({status,contentType:'application/json',
    headers:{'access-control-allow-origin':origin,'access-control-allow-credentials':'true'},
    body:JSON.stringify(status===200?{ok:true,data,ts:Date.now()}:{ok:false,error:data})});
  await p.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(req.method()==='OPTIONS')return route.fallback();
    if(path==='/api/rounds'){s.rounds=[opened()];return respond(route,s.rounds);}
    if(path==='/api/config'){
      s.config.syncedAt=Date.now();
      // Inject a conflict into the authenticated recheck only. Public
      // polling continues independently with the original verified round.
      if(url.origin===origin)return respond(route,s.config);
      const c=structuredClone(s.config);
      if(drift==='stale-config')c.syncedAt-=61000;
      if(drift==='disabled')c.checkoutChannels[surface]=false;
      if(drift==='preparation-off')c.firstRound={enabled:false};
      if(drift==='paused')c.emergencyPaused=true;
      if(drift==='network')c.network='testnet';
      if(drift==='round')c.poolState.currentRoundId=2;
      if(drift==='terms')c.failEarlyBurnBps=1000;
      if(drift==='ineligible')c.questCards.stakeEnabled=false;
      return respond(route,c);
    }
    if(path==='/api/rounds/1'){
      reviewReads++;
      const r=opened();
      if(drift==='clock')r.updatedAt=null;
      if(drift==='stale-chain')r.chainReadAt=r.updatedAt-15000;
      if(drift==='closed')r.state='OBSERVING';
      if(drift==='timeout')return respond(route,{code:'TIMEOUT'},503);
      if(drift==='target')r.targetPriceUsdE8='176000';
      if(drift==='base-price')r.priceUsdE8='117000';
      if(drift==='buffer'){
        r.updatedAt=(r.stakeCloseAt-30)*1000;
        r.secondsRemaining=30;
        r.chainReadAt=r.updatedAt;
      }
      return respond(route,r);
    }
    if(path.startsWith('/api/user/')&&url.searchParams.get('view')!=='balance'){
      return respond(route,{walletAddress:drift==='owner'?seller:wallet,protocolVersion:'v17.5',privateDataVisible:true,
        balanceAvailable:true,ticketsAvailable:true,jettonWallet,a9BalanceRaw:s.balance??'1100000000000',
        ticketRange:{fromRound:1,toRound:1,currentRoundId:1},tickets:s.tickets});
    }
    if(path==='/api/cards/stake-intent'){
      reserves++;
      if(drift==='account-denied')return respond(route,{code:'PILOT_ACCESS_DENIED'},403);
    }
    if(path==='/api/wallet/signing-review' && drift==='review-timeout')return respond(route,{code:'TIMEOUT'},503);
    if(path==='/api/wallet/signing-review' && drift==='review-delay') {
      await p.evaluate(()=>{
        const original=performance.now.bind(performance);
        Object.defineProperty(performance,'now',{configurable:true,value:()=>original()+16000});
      });
    }
    if(path==='/api/cards/stake-verify'){
      checks++;
      const order=s.pendingStakeIntents[0];
      if(verification==='pending')return respond(route,{code:'ONCHAIN_TX_PENDING',proofStatus:'ACK_PENDING'},409);
      const receipt={...order,status:'VERIFIED',cardVerified:true,stakeTxHash:'ab'.repeat(32)};
      if(verification==='wrong')receipt.cardIds=[card.cardId];
      if(verification==='incomplete')receipt.stakeTxHash=null;
      if(verification==='valid'){
        s.tickets=[{...s.exitTicket,roundId:1,amountRaw:order.totalFaceRaw}];
        s.pendingStakeIntents=[];
      }
      return respond(route,receipt);
    }
    return route.fallback();
  });
  await p.exposeFunction('stakeMockAttempt',async()=>{attempts++;});
  await p.route('**/wallet.js*',route=>route.fulfill({contentType:'text/javascript',body:`
    export function walletProvider(onChange) {
      let account;
      return {
        async connect(payload){const r=await window.candidateConnect(payload);account=r.account;onChange?.(account);return r},
        current:()=>window.stakeNetwork?{...account,chain:'-3'}:window.stakeSwitched?{...account,address:'0:'+'4'.repeat(64)}:account,
        send:async tx=>{
          await window.stakeMockAttempt();
          if(window.rejectStake)throw Error('Wallet declined');
          return window.candidateSend(tx);
        },
        async disconnect(){account=null;onChange?.(null)}
      };
    }`}));
  const saved=async (mode,cards)=>{
    const scope='a9:plan:1:mainnet:'+surface+':1:',key=scope+digest(scope+wallet);
    const body=JSON.stringify({mode,cards:cards.map(({tier,cardId,sourceKind,faceValueRaw})=>({tier,cardId,sourceKind,faceValueRaw}))});
    await p.evaluate(([key,value])=>localStorage.setItem(key,value),[key,JSON.stringify([body,digest(key+body)])]);
  };
  const root=p.locator('.stake-list'),slots=p.locator('.stake-slot select'),dialog=p.locator('.tx-review[open]');
  const shot=async name=>{if(evidence)await p.screenshot({path:join(evidence,surface+'-'+name+'.png')});};
  const values=()=>slots.evaluateAll(nodes=>nodes.map(n=>n.value));
  const review=button('Review stake'),authorize=button('Verify and open wallet');
  const show=async()=>{
    try {await slots.first().waitFor();}
    catch(error){
      t.diagnostic('Stake route '+p.url()+' · '+(await p.locator('body').innerText()).slice(0,600));
      throw error;
    }
    await expectNoOverflow('stake slots');
  };
  const refresh=async()=>{
    const heading=await button('Refresh').elementHandle();
    await heading.click();
    await heading.waitForElementState('hidden');
    await p.locator('.stake-list h3').first().waitFor();
  };
  const waitForDone=async()=>{
    await p.locator('.tx-status:not(:empty)').waitFor({state:'attached'});
    await p.waitForFunction(()=>/Check|Could not|pending|expired|Refresh|changed|paused|finish|transaction|fees|available|price|balance|sign|time|Not enough|unavailable|wrong/i.test(document.querySelector('.tx-status').innerText));
  };
  t.after(()=>{if(errors.length)t.diagnostic('Browser notices from injected failures: '+errors.slice(-5).join(', '));});
  await p.goto(origin+'/?lang=en&theme=dark#/market');
  await login();
  await saved('sample',sampleCards(s.config).slice(0,2));
  const showPlan=async()=>{
    await p.evaluate(()=>{location.hash='/round?plan=saved';});
    const planView=p.locator('.plan-saved');
    try {await planView.waitFor();}
    catch(error){
      t.diagnostic('Plan route '+p.url()+' · '+(await p.locator('body').innerText()).slice(0,600));
      throw error;
    }
    const text=await planView.innerText();
    assert.match(text,/A plan does not confirm staking/);
    assert.match(text,/Staking open/);
    assert.match(text,/UTC\+8/);
    assert.equal(attempts+reserves+s.signingActions.length,0);
    assert.equal(await dialog.count(),0);
    await shot('opened');
    await planView.locator('a[href*="view=stakes"]').click();
  };
  await showPlan();
  await show();
  await t.test('A9-25 · sample and direct route cannot choose, reserve, or sign automatically',async()=>{
    assert.match(await root.innerText(),/Sample cards cannot be staked/);
    assert.deepEqual(await values(),['','','']);
    assert.equal(await review.isDisabled(),true);
    assert.equal(attempts+reserves+s.signingActions.length,0);
    await shot('manual');
  });
  await saved('mine',plan);
  await t.test('A9-25 · reopening the saved real card plan waits for deliberate review and checks exact IDs',async()=>{
    await showPlan();
    await show();
    assert.deepEqual(await values(),[card.cardId,card2.cardId,'']);
    assert.equal(attempts+reserves+s.signingActions.length,0);
    assert.equal(await dialog.count(),0);
    await shot('restored');
  });
  await t.test('A9-26 · invalidated card has its own warning, no substitution or partial selection',async()=>{
    for (const [change,expected] of [
      [{status:'SOLD'},/Sold/],[{status:'LISTED'},/Listed/],[{status:'CONSUMED'},/Consumed/],[{status:'FROZEN'},/Frozen/],
      [{ownerUserId:seller},/Ownership/],[{ownerWalletKey:seller},/Ownership/],[{faceValueRaw:'1'},/amount changed/],
      [{lockedRoundId:1},/Ownership/],[{sourceKind:'EVENT'},/Source changed/],[null,/missing/],
    ]){
      s.cards=structuredClone(original);
      if(change) Object.assign(s.cards[0],change);else s.cards.shift();
      await refresh();await show();
      const details=await root.innerText();
      assert.match(details,expected);assert.ok(details.includes(card.cardId));
      assert.deepEqual(await values(),['','','']);
      assert.equal(await review.isDisabled(),true);
      if(change?.status==='LISTED')await shot('unavailable');
    }
    s.cards=structuredClone(original);
    assert.equal(attempts+reserves+s.signingActions.length,0);
  });
  await t.test('A9-27 · existing stake, early exit, pending order, insufficient funds and unverified GRAM',async()=>{
    for (const exited of [false,true]){
      s.tickets=[{...s.exitTicket,roundId:1,exited}];
      await refresh();await p.locator('.stake-ticket').waitFor();
      if(exited)assert.match(await root.innerText(),/Re-entry is unavailable/);
      assert.equal(await slots.count(),0);
    }
    s.tickets=[];s.pendingStakeIntents=[{intentId:'qsi_000000000001',walletKey:wallet,roundId:1,totalFaceRaw:card.faceValueRaw}];
    await refresh();await p.locator('.stake-recovery').waitFor();assert.equal(await slots.count(),0);
    s.pendingStakeIntents=[];
    s.balance='1099999999999';await refresh();await show();
    assert.equal(await review.isDisabled(),true);assert.match(await root.innerText(),/Short by/);
    delete s.balance;
    for(const gram of ['299999999','300000000',null]){
      s.gramNano=gram;await refresh();await show();
      assert.equal(await review.isDisabled(),true);assert.match(await root.innerText(),/GRAM balance unavailable|Add GRAM/);
    }
    s.gramNano='2000000000';
    assert.equal(attempts+reserves+s.signingActions.length,0);
  });
  await t.test('A9-27 · loss of eligibility before review stops the confirmation and a second starter cannot be added',async()=>{
    await refresh();await show();
    drift='ineligible';
    try {
      await review.click();
      await root.getByText(/eligibility changed/).waitFor();
      assert.equal(await dialog.count(),0);
    } finally {drift='';}
    s.cards[2].sourceKind=s.cards[3].sourceKind='NEWBIE_FREE';
    await refresh();await show();
    await slots.first().selectOption(s.cards[2].cardId);
    assert.equal(await slots.nth(1).locator('option[value="'+s.cards[3].cardId+'"]').isDisabled(),true);
    assert.equal(attempts+reserves+s.signingActions.length,0);
    s.cards=structuredClone(original);
  });
  const skew=async ms=>p.evaluate(ms=>{
    window.actualNow??=Date.now;
    Date.now=ms?()=>window.actualNow()+ms:window.actualNow;
  },ms);
  const openReview=async()=>{
    await refresh();await show();
    assert.deepEqual(await values(),[card.cardId,card2.cardId,'']);
    await review.click();await dialog.waitFor();
  };
  await t.test('A9-08 · server time controls first-round deposit checks on fast and slow devices',async()=>{
    for (const delta of [3600000,-3600000]) {
      await skew(delta);
      try {
        await openReview();
        await button('Close review').click();
        assert.equal(attempts+reserves+s.signingActions.length,0);
      } finally {await skew(0);}
    }
  });
  await t.test('A9-28 · fresh review, exact ID, principal, one attached amount and risks, no writes before final confirmation',async()=>{
    await openReview();
    const text=await dialog.innerText();
    for(const part of [card.cardId,card2.cardId,'1,100 A9','0.30 GRAM','6 hours','5%','10%','15%','network fees'])assert.ok(text.includes(part),part);
    assert.equal(text.split('0.30 GRAM').length,2);
    assert.equal(attempts+reserves+s.signingActions.length,0);
    await shot('confirmation');
    await button('Close review').click();
  });
  await t.test('A9-28 · changed account, session network, pause, eligibility, time, fees, principal, GRAM, card and pending state all stop signing',async()=>{
    for (const change of ['owner','network','round','disabled','preparation-off','paused','clock','stale-chain','stale-config','closed','target','base-price','terms','ineligible','timeout','funds','gram','listed','pending','wallet','switched','buffer']) {
      await openReview();
      const reads=reviewReads;
      drift=change;
      if(change==='wallet')await p.evaluate(()=>window.stakeNetwork=true);
      if(change==='switched')await p.evaluate(()=>window.stakeSwitched=true);
      if(change==='funds')s.balance='0';
      if(change==='gram')s.gramNano='1';
      if(change==='listed')s.cards[0].status='LISTED';
      if(change==='pending')s.pendingStakeIntents=[{intentId:'qsi_000000000001',walletKey:wallet,roundId:1,totalFaceRaw:card.faceValueRaw}];
      await authorize.click();await waitForDone();
      assert.equal(attempts+reserves+s.signingActions.length,0,change);
      if(change==='listed')assert.ok((await root.innerText()).includes(card.cardId+' · Listed'));
      if(change!=='wallet'&&change!=='switched')assert.ok(reviewReads>reads,change);
      drift='';delete s.balance;s.gramNano='2000000000';s.cards=structuredClone(original);s.pendingStakeIntents=[];
      if(change==='wallet')await p.evaluate(()=>window.stakeNetwork=false);
      if(change==='switched')await p.evaluate(()=>window.stakeSwitched=false);
    }
  });
  await t.test('A9-29 · other tab preempted check, no parallel reservation',async()=>{
    // An about:blank popup inherits this origin and never requests a document.
    const popup=p.waitForEvent('popup');
    await p.evaluate(()=>{window.open('about:blank');});
    const tab=await popup;
    try {
      await tab.evaluate(()=>new Promise(resolve=>navigator.locks.request('a9.first.stake',()=>new Promise(release=>{window.unlock=release;resolve();}))));
      await p.bringToFront();
      await openReview();await authorize.click();await waitForDone();
      assert.equal(attempts+reserves+s.signingActions.length,0);
      await tab.evaluate(()=>window.unlock());
    } finally {await tab.close();}
  });
  await t.test('A9-29 · refusal leaves the pending original, no automatic retry or verification',async()=>{
    await openReview();
    await p.evaluate(()=>window.rejectStake=true);
    await authorize.click();await button('Check original order').waitFor();
    await p.waitForFunction(()=>/Do not sign again/i.test(document.querySelector('.tx-status').innerText));
    assert.equal(attempts,1);assert.equal(reserves,1);assert.equal(checks,0);
    assert.equal(s.submissions.length,0);assert.equal(await slots.count(),0);
    // Reset only the isolated test order to exercise another independent case.
    s.pendingStakeIntents=[];await p.evaluate(()=>window.rejectStake=false);
  });
  await t.test('A9-29 · signing review timeout keeps original reservation and prevents a second wallet request',async()=>{
    await openReview();
    drift='review-timeout';
    await authorize.click();
    await button('Check original order').waitFor();
    await p.waitForFunction(()=>/Do not sign again/i.test(document.querySelector('.tx-status').innerText));
    assert.equal(attempts,1);assert.equal(reserves,2);assert.equal(checks,0);
    assert.equal(s.submissions.length,0);assert.equal(await slots.count(),0);
    s.pendingStakeIntents=[];drift='';
  });
  await t.test('A9-29 · wallet return and mismatched receipts stay unconfirmed, valid same-order verification completes once',async()=>{
    await openReview();
    await authorize.click();await button('Check original order').waitFor();
    await p.waitForFunction(()=>document.querySelector('.stake-list').innerText.includes('Cards stay locked'));
    assert.equal(s.submissions.length,1);assert.equal(checks,1);
    assert.equal(await slots.count(),0);assert.doesNotMatch(await root.innerText(),/Stake confirmed/);
    await shot('pending');
    for (const mode of ['wrong','incomplete','valid']){
      verification=mode;
      const old=checks;
      await button('Check original order').click();
      if(mode==='valid')await p.locator('.stake-ticket').waitFor();
      else await p.waitForFunction(()=>document.querySelector('.stake-recovery').innerText.includes('Result pending'));
      assert.equal(checks,old+1);
      if(mode!=='valid')assert.doesNotMatch(await root.innerText(),/Stake confirmed/);
      assert.equal(s.submissions.length,1);
    }
    assert.match(await root.innerText(),/Stake confirmed/);
    assert.equal(reserves,3);assert.equal(attempts,2);
    await shot('verified');
  });
  await t.test('A9-27 · denied account at reservation never prepares or calls the wallet',async()=>{
    s.tickets=[];
    await openReview();
    const last=attempts,orders=reserves;
    const prepared=()=>s.requests.filter(item=>item.path.endsWith('/signing-prepare')).length;
    const count=prepared();
    drift='account-denied';
    try {
      await authorize.click();
      await p.locator('.tx-status').filter({hasText:'This account is not eligible for this round.'}).waitFor();
      assert.equal(reserves,orders+1);
      assert.equal(s.pendingStakeIntents.length,0);
      assert.equal(attempts,last);
      assert.equal(prepared(),count);
    } finally {drift='';}
  });
  await t.test('A9-08 · first-round early exit uses server time under clock skew and still rejects stale reads',async()=>{
    s.tickets=[{...s.exitTicket,roundId:1,ticketAddress,ticketAddressRaw:ticketAddress}];
    for (const delta of [3600000,-3600000]) {
      await skew(delta);
      try {
        await refresh();await button('Exit early').click();await dialog.waitFor();
        const last=s.submissions.length;
        drift=delta<0?'stale-chain':'';
        await authorize.click();
        if(drift) {
          await waitForDone();
          assert.equal(s.submissions.length,last);
        } else {
          await p.waitForFunction(()=>/wallet receipt/i.test(document.querySelector('.tx-status').innerText));
          assert.equal(s.submissions.length,last+1);
          assert.equal(s.signingActions.at(-1),'early_exit');
          assert.ok(Math.abs(s.submissions.at(-1).validUntil-now()-300)<5);
        }
      } finally {drift='';await skew(0);}
    }
  });
  await t.test('A9-08 · a late wallet review cannot send an expired early-exit instruction',async()=>{
    await refresh();await button('Exit early').click();await dialog.waitFor();
    const last=attempts,actions=s.signingActions.length;
    drift='review-delay';
    try {
      await authorize.click();await waitForDone();
      assert.equal(s.signingActions.length,actions+1);
      assert.equal(attempts,last);
    } finally {await p.evaluate(()=>{delete performance.now;});}
  });
});
