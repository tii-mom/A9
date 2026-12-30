import { t, state, icon, raw, usd, countdown, available, estimate, balance, roundName, fixture, total, entry, openModal, certificates, pad, modal, unlockProgress } from './ui.js';
import { releasedAt, fullAmount, overview, num } from './money.js';
import { clean } from './joint.js';
import { copyText } from './identity.js';
import { DEMO_GAS } from './demo-gas.js';
import { netChange } from './entry-cost.js';

const stats=fixture.detail;
const token=value=>raw(value)+' A9';
const heading=(title,amount,symbol,caption='')=>`<div class="focus-value">
  <div><span>${title}</span><strong class="${amount.length>16?'exact':''}">${amount}</strong>${caption?'<small>'+caption+'</small>':''}</div>
  <i class="instrument ${symbol}" aria-hidden="true"></i>
  </div>`;
const meter=(pct,description)=>`<div class="track" aria-label="${description}"><i style="width:${Math.min(100,Math.max(0,pct))}%"></i></div>`;
const clock=()=>`<time data-clock>${countdown()}</time>`;
const line=(symbol,name,value)=>`<div class="keyline"><span>${icon(symbol,18)}${name}</span><b>${value}</b></div>`;
const notice=txt=>`<p class="footnote">${icon('shieldAlert',17)}<span>${txt}</span></p>`;
const button=(key,title,primary=false)=>`<button class="btn wide ${primary?'primary':''}" data-action="${key}">${title}${icon('arrowRight',18)}</button>`;
function ticketFee(value){
  const label = t('最低附款','Minimum attached');
  const hint = t('欠存储费时可能需多附 GRAM。实付以扣除退款后的金额为准。演示不扣费。',
    'Storage debt may raise this minimum. Deduct refunds for actual cost. No fee in this demo.');
  return `<aside class="gas">${line('bolt',label,raw(value)+' GRAM')}<small>${hint}</small></aside>`;
}
export function metrics(key='target',back=''){
  const target=BigInt(stats.targetPriceUsdE8),open=BigInt(stats.roundBasePriceUsdE8),price=BigInt(stats.priceUsdE8);
  const ratio=Number((price-open)*10000n/(target-open))/100;
  const budget=BigInt(stats.rewardBudgetRaw);
  const current=entry();
  const self=current?.status==='observation'?BigInt(current.amountRaw):0n;
  const share=total()?Number(self*100000000n/total())/1000000:0;
  const tabs=[['target',t('价格','Price')],['trophy',t('奖池','Pool')],['layers',t('锁仓','Stake')]];
  if(!tabs.some(([id])=>id===key)) key='target';
  const detail=key==='target'?
    heading(t('目标价','Target price'),usd(target),key,'× '+stats.priceMultiplier+' '+t('开轮价','opening price'))+
    `<div class="progress-box">
      <div class="between"><span>${t('当前演示价','Sample price')}</span><b>${usd(price)}</b></div>
      ${meter(ratio,t('开轮价至目标价','Opening price to target'))}
      <div class="between"><small>${t('开轮','Open')}<br>${usd(open)}</small><small>${t('目标','Target')}<br>${usd(target)}</small></div>
    </div>`+
    line('trend',t('当前报价与目标价之差','Gap to target'),usd(target-price))+
    notice(t('本机模拟行情。冲价 12 小时内至少 8 小时均价达标，结束后才算通关。','Local simulated price. At least 8 of 12 hourly averages must reach the target. The result is settled after the challenge.')):
    key==='trophy'?heading(t('本轮奖金预算','Round reward budget'),token(budget),key,t('本地演示','Local demo'))+
      line('coins',t('基础额','Base amount'),token(stats.baseRaw))+
      line('history',t('上轮结余','Carried over'),token(stats.budgetCarryRaw))+
      line('flag',t('已结算有效轮','Qualifying rounds settled'),num(stats.scheduledSettled)+' / '+num(fixture.config.scheduledRounds))+
      line('clock',t('剩余名额（含本轮）','Slots left incl. this round'),num(stats.remainingSlots))+
      `<div class="progress-box"><div class="between"><span>${t('通关奖金解锁','Reward release on success')}</span></div>
        <div class="split-bar"></div><div class="between"><small>20% · ${t('结算时可领','At settlement')}</small><small>80% · ${t('14 天逐秒解锁','Over 14 days')}</small></div></div>`+
      line('layers',t('总锁仓量','Total staked'),token(total()))+
      notice(t('通关后按结算时的锁仓占比分奖。上限为本金的 5 倍，超出部分转入下轮。','Only a pass earns rewards. Your share depends on your stake at settlement and is capped at 5× your principal. The excess budget carries over.')):
      heading(t('总锁仓量','Total staked'),token(total()),key)+
      `<div class="progress-box">${line('wallet',t('我的锁仓','My stake'),state.masked?'••••••':token(self))}${line('chart',t('占当前总量','Share of total'),state.masked?'••••••':self>0n&&share===0?'&lt;0.000001%':share+'%')}</div>`+
      line('trophy',t('本轮奖金预算','Round reward budget'),token(budget))+
      notice(t('未通关按入账时间扣本金。开轮不足 6 小时扣 5%，满 6 小时起扣 10%。锁仓期内提前解押扣 15%。','If the round fails, you lose 5% of principal for stakes credited before hour 6 or 10% from hour 6 onward. Early exit costs 15%.'));
  openModal(roundName(stats.roundId)+' · '+t('轮次数据','Round data'),`
    <div class="switcher">${tabs.map(([id,name])=>`<button data-action="metrics" data-key="${id}" aria-pressed="${key===id}">${name}</button>`).join('')}</div>
    <section class="metric-detail">${detail}</section>
    <button class="clock-line" data-action="timeline">${icon('timer',19)}${t('锁仓剩余','Staking ends in')}<b>${clock()}</b>${icon('chevronRight',16)}</button>
    ${button('rules',t('查看规则与风险','View rules and risks'))}`,back);
}

// Group the nine decimal places optically, without inserting characters in the value.
const parts=text=>{
  const [whole,tail]=text.split('.');
  return '<span class="major">'+whole+'</span>'+(tail?'<span class="minor">.'+tail.match(/.{1,3}/g).map(x=>'<i>'+x+'</i>').join('')+'</span>':'');
};
function exactHero(label,value,mode){
  const live=mode==='claim'||mode==='rewards';
  return `<section class="focus-value amount-hero" data-mode="${mode}">
    <div class="between"><span>${label}</span>
    ${mode==='receipt'?icon('check',23):`<button class="copy-value" aria-label="${t('复制金额','Copy amount')}">${icon('copy',18)}</button>`}</div>
    <strong class="figure" data-large="${value.split('.')[0].length>10}" ${live?'data-reward="claimableTotalRaw"':''}>${parts(value)} <em>A9</em></strong>
    </section>`;
}
function bindCopy(){
  const control=modal.querySelector('.copy-value');
  if(control)control.onclick=()=>copyText(modal.querySelector('.figure').textContent.split(' ')[0].replaceAll(',',''));
}

export function claimSplit(b,paid=false){
  return line('layers',paid?t('本次本金','Principal'):t('本次本金','Claimable principal'),token(b.claimablePrincipalRaw))+
    line('trophy',paid?t('本次奖金','Rewards'):t('本次奖金','Claimable rewards'),paid?token(b.claimableRewardRaw):rewardValue(b,'claimableRewardRaw'));
}

const checkedAmount=n=>n==null?t('待确认','Unverified'):token(n);
const aborted=b=>b.roundState==='TECHNICAL_ABORTED';
const failed=b=>b.roundState==='FAILED_PERMANENT';
const hasRewards=b=>b.totalRewardRaw!=='0';

export function cardExpense(c,amount) {
  const pass=c.roundState==='SUCCEEDED';
  const paid=c.cardCostRaw;
  if(paid==null && !aborted(c))return line('cards',
    amount===undefined?t('买卡实付','Cards paid'):t('买卡实付与净变化','Card cost and net change'),checkedAmount(null));
  const total=aborted(c)?null:netChange(amount,paid);
  const netLabel=pass?t('全解锁后净额','Net after full release'):t('含买卡净变化','Net incl. card');
  return line('cards',t('买卡实付（含手续费）','Card paid incl. fee'),checkedAmount(paid))+
    (pass && hasRewards(c)?line('clock',t('即时奖金减卡价','Initial reward less cost'),checkedAmount(netChange(c.immediateRewardRaw,paid))):'')+
    (amount===undefined?'':line('chart',netLabel,checkedAmount(total)))+
    (aborted(c)?notice(t('本金全额退回。卡片和费用是否退回待确认。','Full principal refund. Card and fee refunds are unverified.')):
    amount===undefined?'':`<p class="fine">${t('净额扣除买卡实付，返还本金不计收益。GRAM 另计。','Net excludes returned principal and deducts card cost. GRAM is separate.')}</p>`);
}

function principalLoss(b) {
  return failed(b)?line('minus',t('本金损失','Principal lost'),token(BigInt(b.amountRaw)-BigInt(b.refundRaw))):'';
}

function rewardHistory(b) {
  return line('trophy',t('奖金总额','Total rewards'),token(b.totalRewardRaw))+
    (hasRewards(b)?
      line('clock',t('累计解锁（含已领）','Unlocked incl. claimed'),rewardValue(b,'unlockedRewardRaw'))+
      line('clock',t('待解锁奖金','Locked rewards'),rewardValue(b,'lockedRemainingRaw')):'')+
    line('check',t('已领本金','Principal claimed'),token(b.claimedPrincipalRaw))+
    line('check',t('已领奖金','Rewards claimed'),token(b.claimedRewardRaw))+
    line('timer',t('领取处理中','Claim in flight'),b.pending?checkedAmount(b.pendingRaw):t('无','None'))+
    line('wallet',t('钱包实收','Wallet received'),checkedAmount(b.receivedRaw));
}

function claimButtons(b) {
  if(b.pending)return '';
  const review=`<button class="btn primary ${hasRewards(b)?'':'wide'}" data-action="claim" ${b.canClaim?'':'disabled'}>${t('核对本次领取','Review claim')}${icon('upRight',17)}</button>`;
  return hasRewards(b)?`<div class="pair"><button class="btn" data-action="vesting">${t('解锁计划','Schedule')}</button>${review}</div>`:review;
}

export function settlement(b) {
  const change=BigInt(b.refundRaw)-BigInt(b.amountRaw)+BigInt(b.totalRewardRaw);
  const claimable=b.pending ?
    notice(t('申请处理中，可领金额和钱包实收待确认，请勿重复申请。','Claim pending. Claimable amount and wallet receipt unverified. Do not resubmit.')):
    line('coins',t('本次可领','Claimable now'),rewardValue(b))+claimSplit(b);
  return `<div class="pass-ledger"><div class="progress-box">${claimable}${principalLoss(b)}</div>`+
    cardExpense(b,change)+
    `<div class="progress-box">${rewardHistory(b)}</div>`+
    `<p class="fine">${t('已领只计入模拟余额，演示不转账。','Claims affect your demo balance only. No real transfers.')}</p></div>`+
    claimButtons(b);
}

export function precision(b,mode){
  const funds=mode==='funds';
  if(!funds && (!b || b.pending))return;
  const value=funds && estimate();
  const summary=b?line('trophy',roundName(b.roundId)+' · '+t('有 A9 待领','Claimable A9'),
    b.pending?checkedAmount(null):rewardValue(b))+
    (hasRewards(b)?line('clock',roundName(b.roundId)+' · '+t('待解锁奖金','Locked rewards'),rewardValue(b,'lockedRemainingRaw')):''):'';
  openModal(funds?t('余额明细','Balance details'):t('可领明细','Claim breakdown'),
    exactHero(funds?t('可用余额','Available balance'):roundName(b.roundId)+' · '+t('有 A9 待领','Claimable A9'),
      fullAmount(funds?available():b.claimableTotalRaw),mode)+
    `<div class="breakdown">${funds?
      line('chart',t('可用 A9 模拟估值','Demo A9 value'),value??t('暂无报价','No quote'))+
      line('wallet',t('可用 GRAM','Available GRAM'),raw(balance())+' GRAM')+summary:
      claimSplit(b)+principalLoss(b)+rewardHistory(b)}</div>
    ${value?`<p class="valuation-note">${t('按模拟行情折算','Demo conversion')} · 1 A9 = ${usd(stats.priceUsdE8)}<br>${t('假设 1 USDT = 1 USD，仅供参考。','Assumes 1 USDT = 1 USD. For reference only.')}</p>`:''}
    <p class="fine">${funds?t('可用余额不含可领 A9 和待解锁奖金。','Your balance excludes claimable A9 and locked rewards.'):
      (b.principalDone?t('本金已领回。','Principal already claimed. '):'')+
      t('总览向下保留两位，领取按完整金额计算。','The overview rounds down to two decimals. Claims use the full amount.')}</p>`+
    (funds?button('records',t('资产记录','Records')):claimButtons(b)));
  bindCopy();
}

export function rewardValue(b,key='claimableTotalRaw'){
  return '<span data-reward="'+key+'">'+token(b[key])+'</span>';
}
export function refreshReward(b){
  if(!b || b.pending || b.ticketAddress!==modal.querySelector('.sheet')?.dataset.ticket)return;
  for(const el of modal.querySelectorAll('[data-reward]')){
    const key=el.dataset.reward;
    if(el.classList.contains('figure')){
      const figure=el.closest('[data-mode]').dataset.mode==='rewards'?fullAmount(b.claimableTotalRaw):raw(b.claimableTotalRaw);
      if(el.textContent!==figure+' A9'){
        el.dataset.large=figure.split('.')[0].length>10;
        el.innerHTML=parts(figure)+' <em>A9</em>';
      }
    } else {
      const shown=el.closest('.bulletin')?overview(b.claimableTotalRaw).text+' A9':
        token(key==='balance'?available()+BigInt(b.claimableTotalRaw):b[key]);
      if(el.textContent!==shown)el.textContent=shown;
    }
  }
  const review=modal.querySelector('[data-action=claim]');
  if(review)review.disabled=!b.canClaim;
  const submit=modal.querySelector('[data-action=claim-now]');
  if(!submit)return;
  submit.dataset.cutoff=b.asOf;
  submit.dataset.total=b.claimableTotalRaw;
  submit.disabled=!b.canClaim;
  const progress=modal.querySelector('.claim-progress');
  if(!progress)return;
  const {pct,text}=unlockProgress(b);
  if(progress.querySelector('b').textContent!==text){
    progress.querySelector('b').textContent=text;
    progress.querySelector('.track i').style.width=pct+'%';
  }
}
export function claim(b,back){
  if(!b?.canClaim)return;
  const {pct,text}=unlockProgress(b);
  openModal(t('核对本次领取','Review claim'),
    exactHero(roundName(b.roundId)+' · '+t('本次可领','Claimable now'),raw(b.claimableTotalRaw),'claim')+
    `<p class="fine">${b.ticketAddress}</p>`+claimSplit(b)+principalLoss(b)+
    (hasRewards(b)?`<div class="progress-box claim-progress"><div class="between"><span>${t('奖金已解锁','Rewards unlocked')}</span><b>${text}</b></div>
      ${meter(pct,t('奖金解锁进度','Reward unlock progress'))}
      <div class="between"><span>${t('待解锁奖金','Locked rewards')}</span><b>${rewardValue(b,'lockedRemainingRaw')}</b></div>
    </div>`:notice(aborted(b)?t('技术中止。退回本金，无奖金。卡片和费用是否退回待确认。','Technical abort. Principal only. Card and fee refunds unverified.'):
      failed(b)?t('本轮未通关，仅退回部分本金。','Round failed. Partial principal refund only.'):t('本轮无奖金，仅退回本金。','No reward. Principal refund only.')))+
    `${line('wallet',t('模拟领取后总余额','New demo balance'),state.masked?'••••••':'<span data-reward="balance">'+token(available()+BigInt(b.claimableTotalRaw))+'</span>')}
    ${ticketFee(DEMO_GAS.CLAIM_NANO)}
    ${button('claim-now',t('模拟领取','Simulate claim'),true)}`,back);
  bindCopy();
  const submit=modal.querySelector('[data-action=claim-now]');
  submit.dataset.cutoff=b.asOf;
  submit.dataset.total=b.claimableTotalRaw;
}
export function claimReceipt(b){
  openModal(t('已更新模拟余额','Demo claim complete'),
    exactHero(roundName(b.roundId)+' · '+t('已加入模拟余额','Added to demo balance'),'+'+raw(b.claimableTotalRaw),'receipt')+
    `<p class="fine">${b.ticketAddress}</p>`+claimSplit(b,true)+
    line('wallet',t('当前模拟余额','Demo balance'),state.masked?'••••••':token(available()))+
    (hasRewards(b)?line('clock',t('待解锁奖金','Locked rewards'),token(b.lockedRemainingRaw)):'')+
    line('wallet',t('真实钱包','Real wallet'),b.receivedRaw==null?t('未转账','No transfer'):checkedAmount(b.receivedRaw))+
    `<p class="fine">${t('仅更新本机模拟余额，未向真实钱包转账。','No real transfer. This demo is not a wallet receipt.')}</p>`+
    button('close',t('返回金库','Back to vault'),true));
  modal.querySelector('.sheet').dataset.ticket=b.ticketAddress;
}
export function exitQuote(c,backTo){
  const amount=BigInt(c.amountRaw), back=amount*85n/100n;
  openModal(t('提前解押','Exit early'),
    heading(t('预计退回','Expected return'),token(back),'layers',roundName(c.round))+
    `<div class="progress-box">${line('layers',t('已锁仓本金','Staked principal'),token(amount))}${line('minus',t('损失本金 · 15%','Loss · 15%'),token(amount-back))}</div>`+
    cardExpense(c,back-amount)+
    ticketFee(DEMO_GAS.DUAL_CLAIM_NANO)+
    notice(t('解押后不退卡，本轮不能再参加。','Your cards will not be returned. You cannot re-enter this round.'))+
    button('exit-now',t('模拟解押','Demo exit')+(state.masked?'':t(' · 损失 ',' · Loss ')+token(amount-back)),true),backTo);
}
export function inbox(b){
  openModal(t('通知','Notifications'),
    (b?.canClaim?`<a href="#/rewards" class="bulletin"><img width="55" height="62" src="./foil/mint.webp" alt=""><div><small>${roundName(b.roundId)} · ${t('有 A9 待领','Claimable A9')}</small><strong>${state.masked?'••••••':'<span data-reward="claimableTotalRaw">'+overview(b.claimableTotalRaw).text+' A9</span>'}</strong></div>${icon('chevronRight')}</a>`:'')+
    `<button class="bulletin" data-action="timeline"><i class="instrument timer"></i><div><small>${roundName(stats.roundId)} · ${t('锁仓剩余','Staking ends in')}</small><strong>${clock()}</strong></div>${icon('chevronRight')}</button>
    <p class="hint">${t('锁仓结束后进入 12 小时冲价期。','A 12-hour challenge follows staking.')}</p>`);
  if(b)modal.querySelector('.sheet').dataset.ticket=b.ticketAddress;
}
export function records(b,back){
  const types={
    practice:['wallet',t('本机模拟补充','Local practice balance')],starter:['trophy',t('T9 起步奖励','T9 starter grant')],sell:['cards',t('卖卡净收','Net sale proceeds')],envelope:['wallet',t('T9 双人红包','T9 envelope')],newbie:['cards',t('新人卡到账','Starter cards')],stake:['layers',t('插卡锁仓','Stake')],exit:['layers',t('提前解押','Exit')],
    claim:['trophy',t('领取 A9','A9 claim')],chest:['bag',t('购买秘境','Realm purchase')],openBoxes:['bag',t('开启秘境','Open realm')],
    fuse:['layers',t('合成费','Fusion fee')],buy:['cards',t('买卡','Buy card')]
  };
  const mask=v=>state.masked?'••••••':v;
  const labels={all:t('全部','All'),t9:'T9',market:t('市场','Market'),quest:t('冲关','Quest'),other:t('其他','Other')};
  const groups=new Set();
  const items=state.movements.map(m=>{
    const [symbol,text]=types[m.kind]||['receipt',t('资产变动','Transfer')],when=new Date(m.time);
    const reference=typeof m.tag==='number'?roundName(m.tag):clean(m.tag);
    const group=['starter','envelope','newbie'].includes(m.kind)?'t9':
      ['buy','sell','fuse','chest','openBoxes'].includes(m.kind)?'market':
      ['stake','exit','claim'].includes(m.kind)?'quest':'other';
    groups.add(group);
    const a9=BigInt(m.amount),gram=BigInt(m.gram||0);
    const delta=(n,unit)=>mask((n>0n?'+':'')+raw(n)+' '+unit);
    const primary=m.kind==='newbie'&&a9===0n&&gram===0n?mask(t('已领','Received')):
      a9!==0n||!gram?delta(a9,'A9'):delta(gram,'GRAM');
    const secondary=a9&&gram?'<small>'+delta(gram,'GRAM')+'</small>':'';
    const stamp=Number.isFinite(when.getTime())?pad(when.getMonth()+1)+'/'+pad(when.getDate())+' '+pad(when.getHours())+':'+pad(when.getMinutes()):'';
    return `<div class="move" data-ledger-kind="${group}">${icon(symbol,19)}<div>${text}
        <small>${stamp?`<time datetime="${when.toISOString()}">${stamp}</time>`:''}${stamp&&reference?' · ':''}${reference}</small></div>
      <div class="${!state.masked&&(a9||gram)>0n?'incoming':''}">${primary}${secondary}</div></div>`;
  }).join('');
  const filters=groups.size<2?'':`<div class="ledger-filters" role="group" aria-label="${t('记录类型','Record type')}">
    ${Object.keys(labels).filter(key=>key==='all'||groups.has(key)).map(key=>
      `<button type="button" data-ledger-filter="${key}" aria-pressed="${key==='all'}">${labels[key]}</button>`).join('')}
    </div>`;
  const summary=b?.canClaim?line('trophy',roundName(b.roundId)+' · '+t('可领取金额','Claimable'),mask(rewardValue(b))):
    b?.pending?line('clock',roundName(b.roundId)+' · '+t('领取处理中','Pending'),mask(checkedAmount(b.pendingRaw))):
    t('本次演示暂无余额变动','No balance changes in this demo session');
  openModal(t('资产记录','Records'),
    `${filters}<div class="ledger">${items||summary}</div>
      ${items?'<p class="fine">'+t('仅显示当前模拟账户的记录。','This demo account only.')+'</p>':''}
      <h3>${t('冲关记录 · 原锁仓本金','Quest passes · Original stake')}</h3>${certificates(true)}
      <a class="btn wide" href="#/market?tab=trade&view=orders">${t('查看市场订单','Market orders')}${icon('arrowRight',17)}</a>`,back);
  const tabs=modal.querySelector('.ledger-filters');
  if(tabs)tabs.onclick=event=>{
    const active=event.target.closest('[data-ledger-filter]');
    if(!active)return;
    for(const button of tabs.children)button.setAttribute('aria-pressed',String(button===active));
    const key=active.dataset.ledgerFilter;
    for(const row of modal.querySelectorAll('[data-ledger-kind]'))row.hidden=key!=='all'&&key!==row.dataset.ledgerKind;
  };
}

export function vesting(b,back,day=0) {
  if(!b || b.pending || !hasRewards(b))return;
  const days=b.vestingSeconds/86400;
  const steps=Array.from({length:days+1},(_,i)=>releasedAt(b,i*86400));
  const caption=i=>i===0?t('结算时','Settlement'):t('第 '+i+' 天','Day '+i);
  const amount=n=>state.masked?'••••••':token(n);
  openModal(roundName(b.roundId)+' · '+t('解锁计划','Vesting'),`
    <div class="release">
      <div class="between"><span>${t('累计解锁 · 试算','Unlock preview')}</span><b></b></div>
      <strong></strong>
      <div class="steps" aria-hidden="true">${steps.map(v=>`<i style="height:${Number(1000n*v.unlocked/BigInt(b.totalRewardRaw))/10}%"></i>`).join('')}</div>
      <input type="range" min="0" max="${days}" value="0" aria-label="${t('解锁天数','Days since settlement')}">
      <div class="between"><span>${caption(0)}</span><span>${caption(days)}</span></div>
    </div>
    <div class="release-left"></div>
    ${line('trophy',t('奖金总额','Total reward'),amount(b.totalRewardRaw))}
    ${line('check',t('已领奖金','Rewards claimed'),amount(b.claimedRewardRaw))}
    ${line('wallet',t('现在可领奖金','Claimable now'),state.masked?'••••••':rewardValue(b,'claimableRewardRaw'))}
    ${notice(t('拖动查看每日进度。结算时解锁 20%，其余分 14 天逐秒解锁。累计值含已领奖金，试算不影响余额。','Drag to preview each day. 20% unlocks at settlement and the rest every second over 14 days. Totals include claimed rewards. Your balance won’t change.'))}
    <p class="fine">${!b.dynamicVesting?t('本样本固定在指定结算时点，独立于冲关页。','This example uses a fixed settlement clock independent of Quest.'):state.certificates.some(c=>c.precisionSample)
      ?t('仅测试大额显示，金额独立于冲关页的奖池。','Large numbers test the layout only. This sample is separate from the Quest pool.')
      :t('为演示逐秒解锁，金库从打开页面时模拟结算，独立于冲关页倒计时。','To show rewards unlocking each second, the vault simulates settlement on page load. Its clock is separate from the Quest countdown.')}</p>
    ${button('claim',t('核对本次领取','Review claim'),true)}`,back);
  modal.querySelector('[data-action=claim]').disabled=!b.canClaim;
  const panel=modal.querySelector('.release');
  const scrub=panel.querySelector('input');
  const bars=[...panel.querySelectorAll('.steps i')];
  function paint(day){
    scrub.value=day;
    scrub.style.setProperty('--fraction',100*day/days+'%');
    scrub.setAttribute('aria-valuetext',caption(day)+' · '+amount(steps[day].unlocked));
    panel.querySelector('b').textContent=caption(day);
    const value=panel.querySelector('strong');
    value.textContent=amount(steps[day].unlocked);
    value.dataset.large=value.textContent.length>21;
    document.querySelector('.release-left').innerHTML=line('clock',t('届时待解锁','Still locked then'),amount(steps[day].remaining));
    bars.forEach((bar,i)=>bar.classList.toggle('lit',i<=day));
  }
  scrub.oninput=()=>paint(scrub.valueAsNumber);
  const plot=panel.querySelector('.steps');
  plot.onpointerdown=e=>{plot.setPointerCapture(e.pointerId);point(e)};
  plot.onpointermove=e=>{if(plot.hasPointerCapture(e.pointerId))point(e)};
  function point(e){
    const bounds=plot.getBoundingClientRect();
    const day=Math.max(0,Math.min(days,Math.floor((e.clientX-bounds.left)*(days+1)/bounds.width)));
    if(day!==scrub.valueAsNumber) paint(day);
  }
  paint(day);
}
