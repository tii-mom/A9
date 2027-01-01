import {planLoss,planTotal} from './preselection-store.js';
import {overview,raw} from '../js/money.js';
import {workbench,element} from './workbench.js';
import {newbieOffer,face} from './panels.js';
import {icon} from '../js/primitives.js';

// Only the explicit Quest and Guide links select this flow. Ordinary Gifts,
// shared chest links and restored tabs retain the regular Vault layout.
export const starterRoute=hash=>/^#\/rewards\?view=benefits&gift=starter(?:&from=plan)?$/.test(hash);
export function endStarter() {
  if(starterRoute(location.hash))history.replaceState(history.state,'','#/rewards?view=benefits');
}

export function eligibility(mine,config) {
  if(mine?.newbieClaimed===true)return 'claimed';
  if(config?.questCards?.enabled===false)return 'disabled';
  if(config?.questCards?.enabled!==true || config.stale || config.degraded || mine?.newbieClaimed!==false ||
     mine.stale || mine.degraded || mine.snapshotStale)return 'unknown';
  const {newbieQuota:q}=mine;
  if(q?.tier!=null && q.tier!=='T1' || q?.channel!=null && q.channel!=='NEWBIE_FREE')return 'unknown';
  if(q?.claimable===false) {
    const empty=q.exhausted===true || q.remainingClaims===0 ||
      (Number.isSafeInteger(q.remainingCount) && q.remainingCount>=0 && q.remainingCount<q.perUserCount);
    return empty?'empty':'ineligible';
  }
  const count=newbieOffer(mine,config);
  return count===20 && q.perUserCount===count && (config.questCards.newbieFreeCount??count)===count &&
    (q.exhausted==null || q.exhausted===false) ? count : 'unknown';
}

// D1 also returns starter cards acquired earlier by resale. Only subtract
// known IDs from the authenticated preflight, never a numeric inventory delta.
export function newStarterBatch(result,prior) {
  if(!Array.isArray(result?.cards) || result.count!==result.cards.length || !Array.isArray(prior))return null;
  const existing=new Map(prior.map(c=>[c.cardId,c]));
  const ids=new Set(), cards=[];
  for(const card of result.cards){
    if(!card || ids.has(card.cardId))return null;
    ids.add(card.cardId);
    const known=existing.get(card.cardId);
    if(!known)cards.push(card);
    else if(known.sourceKind!=='NEWBIE_FREE' || known.sourceKind!==card.sourceKind ||
      known.tier!==card.tier || known.ownerWalletKey!==card.ownerWalletKey || known.ownerUserId!==card.ownerUserId)return null;
  }
  return {...result,count:cards.length,cards};
}

export function showStarterRules(host,t,config) {
  const sheet=workbench(host,t,t('新人 T1 怎么用？','How starter T1 cards work'));
  const value=config?.questCards?.tiers?.T1?.faceValueRaw;
  const amount=/^[1-9]\d{0,36}$/.test(value)?BigInt(value):100000000000n;
  const early=config?.earlyWindowSeconds;
  const hours=(Number.isSafeInteger(early) && early>0 ? early:21600)/3600;
  const fee=overview(planTotal([{faceValueRaw:amount}]).attached).text;
  const rates={earlyWindowSeconds:hours*3600};
  for (const [key,base] of [['failEarlyBurnBps',500],['failLateBurnBps',1000],['earlyExitBurnBps',1500]]) {
    const bps=config?.[key];
    rates[key]=Number.isSafeInteger(bps) && bps>=0 && bps<=10000?bps:base;
  }
  const before=raw(planLoss(amount,rates,0)),after=raw(planLoss(amount,rates,rates.earlyWindowSeconds));
  const exit=raw(planLoss(amount,rates,0,true));
  const paragraph=(title,text)=>sheet.append(element('h3','',title),element('p','',text));
  sheet.classList.add('starter-rules');
  paragraph(t('每轮最多用 1 张新人卡','One starter card per round'),
    t('每轮只能参加一次，共选 1–3 张卡。新人 T1 转手后也一样。领卡不要求持有 A9、购买秘境或先合成。',
      'Enter once per round with 1–3 cards. The starter limit stays after resale. No A9 balance, purchase or fusion is required to claim.'));
  paragraph(t('只用 1 张新人 T1 试算','Example with one starter T1'),
    t('自备本金 '+raw(amount)+' A9，锁仓另附 '+fee+' GRAM，网络费另计。锁仓后卡不退。',
      'Supply '+raw(amount)+' A9 and attach '+fee+' GRAM, plus network fees. Staking consumes the card.'));
  paragraph(t('本金损失只算一种','Only one loss applies'),
    t('未通关按本金入账时间算。开轮后不足 '+hours+' 小时入账损失 '+before+' A9，满 '+hours+' 小时起损失 '+after+' A9。锁仓期提前解押损失 '+exit+' A9，本轮不能再参加。',
      'If the round fails, lose '+before+' A9 when credited before hour '+hours+', or '+after+' A9 from hour '+hours+'. Exiting early costs '+exit+' A9 and bars re-entry this round.'));
  const dismiss=element('button','btn primary',t('知道了','Got it'));
  dismiss.onclick=()=>sheet.closest('dialog').close();
  sheet.append(dismiss);
}

// Retain the normal vault, wallet action, card components and navigation.
export function welcomeGuest(host,t,settings) {
  const card=host.querySelector('.guest-card');
  const usage=host.querySelector('.guide-unlock');
  if(!card || !usage)return;
  card.classList.add('newcomer');
  card.innerHTML=`<h2 class="starter">${icon('cards',17)}${t('新人礼','Welcome gift')}</h2>
    <strong>${t('20 张 T1 冲关卡','20 T1 cards')}</strong>
    <p>${t('符合条件可免费领一次。<br>无需购买秘境，领完即止。','Free once if eligible.<br>No purchase needed. While supplies last.')}</p>
    <button type="button" class="btn primary" data-connect>${icon('wallet',18)}<span>${t('连接钱包查资格','Check with wallet')}</span></button>
    <small>${icon('shieldAlert',14)}${t('仅登录，不扣款，不自动锁仓','Sign in only. No charge or auto-staking.')}</small>
    <div class="starter-fan" aria-hidden="true">${face('T1').repeat(3)}</div>`;
  usage.classList.add('starter-terms');
  usage.innerHTML=`<div class="between"><h2>${icon('cards',18)}${t('新人卡怎么用','Using starter cards')}</h2>
    <button class="inline" aria-haspopup="dialog">${t('用卡规则','Rules')}${icon('chevronRight',15)}</button></div>
    <div class="unlock-rule"><div><strong>${t('1 张','1 card')}</strong>${t('每轮新人卡上限','Starter limit per round')}</div>
    <div><strong>100 A9</strong>${t('每张自备本金','Your stake per card')}</div></div>
    <p>${t('另需准备 GRAM。锁仓后卡不退，本金有损失风险。','Bring GRAM too. Staking consumes the card and risks your principal.')}</p>`;
  usage.querySelector('button').onclick=()=>showStarterRules(host,t,settings());
  host.querySelector('.guide-tiers h2').textContent=t('卡片图鉴 · 非持仓','Card guide · Not holdings');
  host.querySelector('.guide-tiers p').textContent=t('卡面数字是使用时需要自备的 A9 本金。','Each face value is the A9 principal you supply.');
}
