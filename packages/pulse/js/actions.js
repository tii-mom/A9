import {joint,preOpen,clean} from './joint.js';
import * as demo from './demo-data.js';
import { num, overview, quote } from './money.js';
import {cardCost, netChange, principalGap} from './entry-cost.js';
import { paperPath, reduce, illuminate } from './primitives.js';
import {roundGuide} from './round-guide.js';
import { state, t, raw, usd, icon, card, openModal, closeModal, render, toast, row, roundName,
  available, balance, stakeReserve, entry, total, ticket, fixture, isEarly, owned, tiers, now, pad,
  applyTheme, sheetSignal, passStub, toggleLanguage, countdown, reports, nameOf, priceOf, candleStrip } from './ui.js';

import { profile, chooseFace, poster, copyText } from './identity.js';
import * as panels from './panels.js';
export {refreshReward} from './panels.js';
import sheetCSS from './dialog.css';

// The sheet styles travel with this chunk and only mount once.
const style=document.createElement('style');
style.textContent=sheetCSS;
document.head.append(style);
let chosen = [];
const token = v => raw(v)+' A9';
const note = message => `<p class="hint">${message}</p>`;
const submit = (action,label,disabled=false) =>
  `<button class="btn primary wide" data-action="${action}" ${disabled?'disabled':''}>${label}</button>`;
const link = (to, label) => `<a class="btn wide" href="#/${to}">${label}${icon('arrowRight',17)}</a>`;
// Pad the fee allowance for display, retaining any precision beyond cents.
const [feeWhole,feeFraction='']=raw(stakeReserve).split('.');
const stakeFee = feeWhole+'.'+feeFraction.padEnd(2,'0')+' GRAM';
const stats = fixture.detail;
const selected = (cards=owned())=>chosen.map(id=>cards.find(c=>c.cardId===id)).filter(Boolean);
const stake = cards=>cards.reduce((sum,c)=>sum+BigInt(c.faceValueRaw),0n);
const projection=(amount,early)=>quote(amount,total(),BigInt(stats.rewardBudgetRaw),early,BigInt(fixture.config.maxRewardCapMultiplier));
const mayStake = cards => !entry() && now()<state.round.stakeCloseAt && chosen.length > 0 &&
  chosen.length <= 3 && chosen.length === cards.length && stake(cards)<=available() && balance()>=stakeReserve;

function cardOrigin(c,withPrice=false) {
  const label=({
    MARKET:t('买入','Bought'), CHEST:t('随箱','Chest'),
    T9:t('T9 红包','T9 gift'), FUSION:t('合成','Fused'), NEWBIE_FREE:t('新人','Starter')
  })[c.sourceKind] || t('来源待确认','Unknown source');
  const paid=withPrice && c.sourceKind==='MARKET' ? cardCost([c]) : null;
  return label+(c.serialNo?' #'+c.serialNo:'')+(paid==null?'':' · '+token(paid));
}
function sourceChoices(active,inventory) {
  return active.map((current,i)=>{
    const options=new Map();
    for(const c of [current,...inventory]){
      if(c.tier===current.tier && (c===current || !chosen.includes(c.cardId))) {
        const name=cardOrigin(c,true);
        if(!options.has(name))options.set(name,c.cardId);
      }
    }
    const label=pad(i+1)+' · '+current.tier;
    const paid=cardCost([current]);
    const precise=paid!==null && token(paid).length>12;
    return options.size>1?`<label class="card-source">${label}
      <select data-slot="${i}" aria-label="${label} · ${t('选择卡片来源','Choose card source')}">
        ${[...options].map(([name,id])=>`<option value="${id}">${name}</option>`).join('')}
      </select></label>${precise?`<div class="card-source">${t('实付','Paid')}<b>${token(paid)}</b></div>`:''}`:
      `<div class="card-source">${label}<b>${cardOrigin(current,true)}</b></div>`;
  }).join('');
}
function slots(cards,inventory) {
  const amount=stake(cards);
  const early=isEarly();
  const {failLoss,exitLoss}=projection(amount,early);
  // Reserve one stable line for a uniform inventory. Paid, numbered and
  // mixed-source cards always keep their itemized details and selectors.
  const first=inventory[0];
  const sameOrigin=['CHEST','FUSION','NEWBIE_FREE'].includes(first?.sourceKind) &&
    inventory.every(c=>c.sourceKind===first.sourceKind && !c.serialNo && !c.purchase);
  const loss=(label,rate,value)=>`<div><span>${label} · ${rate}%</span><strong>${amount?token(value):'—'}</strong></div>`;
  return `<div class="slots quest-art">
     ${[0,1,2].map(i=>cards[i]
        ? `<button class="slot filled" data-action="unpick" data-id="${cards[i].cardId}" aria-label="${t('移除','Remove')} ${cards[i].tier}">${card(cards[i].tier)}<span class="remove-mark">${icon('x',13)}</span></button>`
        : `<span class="slot" aria-hidden="true">${pad(i+1)}</span>`).join('')}
     <div class="slot-total"><span>${t('锁仓本金','Principal')}</span><b>${token(amount)}</b>
       ${sameOrigin?`<small>${t('卡片来源','Source')} · ${cardOrigin(first)}</small>`:''}
     </div>
  </div>
  <div class="loss-preview">
    ${loss(t('未通关损失','If failed'),early?5:10,failLoss)}
    ${loss(t('提前解押损失','Early exit'),15,exitLoss)}
  </div>${sameOrigin?'':sourceChoices(cards,inventory)}`;
}
function choose() {
  if(preOpen())return openModal(t('开启锁仓将停止红包助力','Before the round'),
   note(t('本轮将进入模拟锁仓期。已获得的红包奖励仍可领取。','Starting this demo round ends new assists. Existing rewards remain.'))+
   (state.shared.host?submit('start-joint',t('开启模拟锁仓并选卡','Start and pick cards')):note(t('请等发起人在 T9 开启锁仓','Waiting for the host')))+
   '<a class="joint-link" href="/">'+t('返回 T9','Back to T9')+'</a>');

  const cards = owned();
  const funds=overview(available());
  openModal(t('选择冲关卡','Choose cards')+` · ${chosen.length}/3`,`
    <div id="picked"></div>
    ${note(t('每轮一次，选 1–3 张，锁仓后卡不退。自备等额 A9，预留 ','Once per round. Use 1–3 non-returnable cards, match their value in A9 and reserve ')+stakeFee+t(' 支付网络费。',' for fees.'))}
    ${cards.some(c=>c.sourceKind==='NEWBIE_FREE')?note(t('新人 T1 每轮最多用 1 张，转手后规则相同。','Only one starter T1 per round, including purchased ones.')):''}
    <span class="pick-status" role="status" aria-atomic="true"></span>
    ${tiers.map(tier=>{
      const group = cards.filter(c=>c.tier===tier);
      if (!group.length) return '';
      return `<div class="choice" data-group="${tier}">
        <div class="thumb" aria-hidden="true">${card(tier)}</div>
        <div><b>${priceOf(tier)} A9</b><small>${tier} · ${t(`可用 ${group.length} 张`,`${group.length} available`)}</small></div>
        <div class="step">
          <button class="circle" data-action="minus" data-tier="${tier}" aria-label="${t('减少','Remove')} ${tier}">${icon('minus',17)}</button>
          <b></b>
          <button class="circle" data-action="plus" data-tier="${tier}" aria-label="${t('增加','Add')} ${tier}">${icon('plus',17)}</button>
        </div></div>`;
    }).join('')}
    ${cards.length?'':link('market',t('前往市场','Go to market'))}
    <div class="selection-footer">
      ${row(t('可用余额','Available'),state.masked?'••••••':(funds.prefix ? token(available()) : funds.text+' A9'))}
      <div class="choice-gap" role="status"></div>
      ${submit('review','',true)}
    </div>
  `);
  const picked=document.querySelector('#picked');
  picked.onchange=e=>{
    const i=Number(e.target.dataset.slot);
    const replacement=owned().find(c=>c.cardId===e.target.value);
    if(replacement && selected()[i]?.tier===replacement.tier && !chosen.includes(replacement.cardId))
      chosen[i]=replacement.cardId;
    refreshChoice(false);
    picked.querySelector(`select[data-slot="${i}"]`)?.focus({preventScroll:true});
  };
  refreshChoice(false);
}
// Give the source and the destination a short, paired motion. A flying button
// would cross the loss preview and move the tap target during rapid edits.
function moveCard(picked,previous,active,removed,cards) {
  const slots=picked.querySelectorAll('.slot');
  const adding=active.length>previous.length;
  const index=adding ? previous.length : removed;
  if(index<0) return;
  const slot=slots[index];
  const card=adding ? active[index] : cards.find(c=>c.cardId===previous[index].dataset.id);
  const thumb=card && document.querySelector(`[data-group="${card.tier}"] .thumb`);
  if(thumb) {
    thumb.getAnimations().forEach(a=>a.cancel());
    thumb.animate([
      {transform:'none'},
      {transform:adding?'translateY(-6px) rotate(-5deg)':'translateY(3px) scale(.93)',offset:.32},
      {transform:'none'}
    ],{duration:220,easing:'ease-out'});
  }
  if(adding) {
    slot.classList.add('receiving');
    return;
  }
  const face=previous[index].querySelector('.pass');
  slot.classList.add('released');
  face.classList.add('departing');
  face.setAttribute('aria-hidden','true');
  slot.append(face);
  const exit=face.animate([{transform:'none',opacity:1},
    {transform:'translateY(15px) rotate(-8deg) scale(.78)',opacity:0}],{duration:150,easing:'ease-out'});
  exit.onfinish=exit.oncancel=()=>face.remove();
  for(let i=index;i<active.length;i++) slots[i].classList.add('shifting');
}
function refreshChoice(animate=true){
  const cards=owned();
  const active=selected(cards);
  const picked=document.querySelector('#picked');
  const previous=[...picked.querySelectorAll('.filled')];
  const removed=previous.findIndex(item=>!chosen.includes(item.dataset.id));
  const focused=previous.indexOf(document.activeElement);
  picked.innerHTML=slots(active,cards);
  if(focused>=0 && removed<0)picked.querySelectorAll('.filled')[focused]?.focus({preventScroll:true});
  if(animate && !reduce.matches && !document.hidden && picked.animate) moveCard(picked,previous,active,removed,cards);
  const principal=token(stake(active));
  document.querySelector('.pick-status').textContent=t(`已选 ${active.length} 张，锁仓本金 ${principal}`,`${active.length} selected. Principal ${principal}`);
  document.querySelector('#modal-title').textContent=t('选择冲关卡','Choose cards')+` · ${chosen.length}/3`;
  document.querySelectorAll('.choice').forEach(group=>{
    const tier=group.dataset.group;
    const count=active.filter(c=>c.tier===tier).length;
    group.classList.toggle('chosen',count>0);
    const ownedGroup=cards.filter(c=>c.tier===tier);
    const starters=ownedGroup.filter(c=>c.sourceKind==='NEWBIE_FREE').length;
    if(starters){
      const capped=active.some(c=>c.sourceKind==='NEWBIE_FREE');
      const own=ownedGroup.length;
      group.querySelector('small').textContent=starters===own
        ? (capped?t('新人卡已达本轮上限','Starter limit reached'):t('持有 '+own+' 张 · 每轮限 1 张',own+' held · 1 per round'))
        : t('共 '+own+' 张 · 新人卡 '+starters+' 张，限用 1 张',own+' held · '+starters+' starter, use 1');
    }
    group.querySelector('.step b').textContent=count;
    const minus=group.querySelector('[data-action="minus"]');
    const plus=group.querySelector('[data-action="plus"]');
    const focused=document.activeElement;
    minus.disabled=count===0;
    plus.disabled=chosen.length>=3||!cards.some(c=>c.tier===tier&&!chosen.includes(c.cardId)&&(c.sourceKind!=='NEWBIE_FREE'||!active.some(x=>x.sourceKind==='NEWBIE_FREE')));
    if (focused===plus && plus.disabled) minus.focus({preventScroll:true});
    if (focused===minus && minus.disabled) plus.focus({preventScroll:true});
  });
  const review=document.querySelector('[data-action="review"]');
  const a9Gap=principalGap(available(),0n,stake(active));
  const gram=balance();
  const fee=stakeReserve;
  const shortfalls=[];
  if(a9Gap>0n)shortfalls.push(token(a9Gap));
  if(gram!==null && gram<fee)shortfalls.push(raw(fee-gram)+' GRAM');
  const gap=document.querySelector('.choice-gap');
  gap.textContent=gram===null ? t('网络费余额待确认','Fee balance unverified') :
    shortfalls.length && !state.masked ? t('还差 ','Short by ')+shortfalls.join(' + '):'';
  review.textContent=!active.length?t('请先选卡','Select cards first'):a9Gap>0n?t('可用 A9 不足','Insufficient A9'):gram===null || gram<fee?t('GRAM 余额不足','Insufficient GRAM'):t('核对锁仓','Review stake')+(state.masked?'':' · '+principal);
  review.disabled=!mayStake(active);
}
function entryReceipt(cards,first,late){
  const cost=cardCost(cards);
  if(cost===null) return `<p class="cost-missing">${t('卡价和扣除卡价后的金额待确认。通关奖金未扣卡价。','Card cost and net change unverified. Reward excludes card cost.')}</p>`;
  const net=amount=>token(netChange(amount,cost));
  return `<section class="stake-net" data-loss="${BigInt(first.prize)<cost}">
    ${row(t('已付卡价 · 含手续费','Cards paid · incl. fee'),token(cost))}
    ${row(t('通关全额解锁后净变化','Net after full unlock'),net(first.prize))}
    <details><summary>${t('其他结局 · 已扣卡价，不含 GRAM','Other outcomes · incl. cards, excl. GRAM')}${icon('chevronRight',16)}</summary>
      ${row(t('通关 · 只领即时部分','Pass · immediate only'),net(first.immediate))}
      ${row(t('未通关 · 不足 6 小时入账','Miss · before 6h'),net(-first.failLoss))}
      ${row(t('未通关 · 满 6 小时起入账','Miss · from 6h'),net(-late.failLoss))}
      ${row(t('提前解押','Early exit'),net(-first.exitLoss))}
    </details>
  </section>`;
}
function review(recheck=false){
  const cards=selected();
  if (!mayStake(cards)) return choose();
  const amount = stake(cards);
  const early = isEarly();
  const first = projection(amount,true);
  const late = projection(amount,false);
  const tiersUsed = cards.map(c=>c.tier+' '+cardOrigin(c)).join(' + ');
  const risk=(title,rate,value,current)=>{
    const tag=(current||rate===15)?'strong':'b';
    return `<div class="bill-row" data-rate-bps="${rate*100}" ${current?'aria-current="true"':''}>
      <span>${title} · ${rate}%</span><${tag}>${token(value)}</${tag}></div>`;
  };
  openModal(t('核对锁仓','Review stake'),`
    <div class="summary quest-art">
      <div><span>${roundName(stats.roundId)} · ${t('锁仓本金','Principal')}</span>
        <strong>${token(amount)}</strong>
        <small>${t(`使用 ${cards.length} 张冲关卡`,cards.length===1?'1 card':cards.length+' cards')} · ${tiersUsed}</small>
      </div><div class="spend" aria-hidden="true">${cards.map(c=>card(c.tier)).join('')}</div>
    </div>
    <section class="loss-lines">
      <h3>${t('可能损失的本金','Principal at risk')}</h3>
      ${recheck?`<p role="alert">${t('锁仓阶段已变化，请重新核对风险。','Staking phase changed. Review the risks again.')}</p>`:''}
      ${risk(t('未通关 · 不足 6 小时入账','Failed · Credit before 6h'),5,first.failLoss,early)}
      ${risk(t('未通关 · 满 6 小时起入账','Failed · Credit at 6h or later'),10,late.failLoss,!early)}
      ${risk(t('锁仓期内提前解押','Early exit during staking'),15,first.exitLoss,false)}
      <p>${t(`当前按 ${early?5:10}% 试算。自开轮起，按实际入账时间判定。`,`Now ${early?5:10}%. The rate is set by the time from opening to stake credit.`)}</p>
    </section>
    <aside class="stake-fee">
      ${row(t('预留网络费','Network fee allowance'),stakeFee)}
      <p>${t('演示不扣费，实际费用看钱包记录。','No demo fee. Actual fee shown on receipt.')}</p>
    </aside>
    <details class="estimate">
      <summary>${row(t('预计通关奖金','Est. pass reward'),token(first.prize))}${icon('chevronRight',16)}</summary>
      <div>${row(t('结算时解锁 · 20%','At settlement · 20%'),token(first.immediate))}
      ${row(t('14 天解锁 · 80%','Over 14 days · 80%'),token(first.locked))}
      ${note(t('通关后可申请领回全部本金 + 个人奖金的 20%，其余奖金分 14 天逐秒解锁。','On success, you can claim your principal and 20% of your reward. The rest unlocks every second over 14 days.'))}
      ${note(t('按当前总锁仓加上本次本金试算。通关奖金按结算时的锁仓占比分配，受本轮预算限制，最多为本金的 5 倍。','This estimate includes your proposed stake. On success, your share of the round budget depends on the final total staked. Your reward is capped at 5× your principal.'))}</div>
    </details>
    ${entryReceipt(cards,first,late)}
    <p class="stake-estimate">${t('按当前份额估算，不含 GRAM，以结算为准。','Current share, excluding GRAM. Final amount set at settlement.')}</p>
    <p class="stake-warning">${icon('shieldAlert',17)}${t('锁仓后卡不退，提前解押后本轮不能再参加。','Staking consumes your cards. After an early exit you can’t re-enter this round.')}</p>
    <div class="pair"><button class="btn" data-action="edit">${t('重选','Edit')}</button>
      <button class="btn primary" data-action="stake" data-early="${early}" ${recheck?'data-recheck':''}>
        ${recheck?t('重新核对','Review again'):t('确认模拟锁仓','Simulate stake')}${icon('arrowRight',18)}</button></div>`,'edit');
}
function details(address,b,back='') {
  const c = state.certificates.find(x=>x.id===address);
  if (!c) return toast(t('没找到对应的冲关记录','No matching pass'));
  let body;
  if (b) body=panels.settlement(b);
  else if(c.status==='observation') {
    const principal=BigInt(c.amountRaw),pct=c.isFirst6h?5:10;
    const loss=rate=>state.masked?'':(' · '+token(principal-principal*BigInt(100-rate)/100n));
    body=panels.cardExpense(c)+row(t('未通关损失','Loss on failure'),pct+'%'+loss(pct))+
      row(t('锁仓期提前解押损失','Early exit loss'),'15%'+loss(15))+
      note(t('尚未结算。提前解押不退卡，本轮不能再参加。','Pending settlement. Early exit consumes your cards and ends participation.'))+
      (entry()===c && now()<state.round.stakeCloseAt?`<button class="btn wide" data-action="exit">${t('提前解押','Exit early')}</button>`:'');
  } else if(c.status==='exited') {
    const refund=BigInt(c.amountRaw)*85n/100n;
    body=row(t('已解押退回','Returned'),token(refund))+panels.cardExpense(c,refund-BigInt(c.amountRaw))+
      note(t('仅计入模拟余额，无真实转账。','Demo balance only. No real transfer.'));
  } else body=note(t('冲关记录待确认，暂不能领取。','Pass unverified. Claim unavailable.'));
  openModal(roundName(c.round)+' · '+t('冲关记录','Quest pass'),passStub(c)+body,back);
}
function report(id,back,hour=11) {
  const item = reports.find(x=>x.roundId===Number(id));
  if (!item) return;
  const target=BigInt(item.targetPriceUsdE8);
  const gaps=item.candles.map(c=>BigInt(c.twapPriceUsdE8)-target);
  // One vertical scale on both sides of the target, with room below for hour labels.
  const scale=Math.max(1,...gaps.map(v=>Number(v)/(v<0n?-20:60)));
  openModal(roundName(id)+' · '+(item.qualifiedCandles>=8?t('通关','Passed'):t('未通关','Missed')),
    `<div class="score">
       <div class="between"><b>${t('达标小时','Hours passed')}</b><strong>${item.qualifiedCandles} / 12</strong></div>
       ${candleStrip(item)}
       <div class="between"><span>${t('目标价格','Target price')}</span><b>${usd(item.targetPriceUsdE8)}</b></div>
     </div>`+
    `<section class="replay">
      <div class="between"><div><span class="hour-label"></span><strong></strong></div>
        <button class="btn" type="button"></button></div>
      <div class="replay-gap"></div>
      <div class="beats">${item.candles.map((c,i)=>{
        const height=(Math.abs(Number(gaps[i]))/scale).toFixed(2);
        return `<button class="${c.qualified?'hit':''}" aria-label="${t('第 '+(i+1)+' 小时','Hour '+(i+1))} · ${usd(c.twapPriceUsdE8)} · ${c.qualified?t('达标','Passed'):t('未达标','Missed')}"><i style="height:${height}%"></i><small>${pad(i+1)}</small></button>`;
      }).join('')}</div>
      <div class="replay-status between"><span></span><b></b></div>
    </section>`+
    note(t('点选或拖动查看每小时均价。在区块链外算出的均价达到虚线目标价，就算达标。12 小时内至少 8 小时达标才通关。','Tap or drag to see hourly averages, calculated outside the blockchain. At least 8 of 12 must reach the dashed target line.'))+
    `<details class="report-list"><summary>${t('全部 12 小时均价','All 12 hourly averages')}${icon('chevronRight',17)}</summary>
      <div class="hours">${item.candles.map(c=>`<div class="${c.qualified?'qualified':''}"><small>${t(`第 ${pad(c.candleIndex+1)} 小时`,`Hour ${pad(c.candleIndex+1)}`)} ${c.qualified?'✓':'–'}</small><b>${usd(c.twapPriceUsdE8)}</b></div>`).join('')}</div></details>
    <details class="report-list"><summary>${t('奖金分配 · 演示','Reward allocation · Demo')}${icon('chevronRight',17)}</summary>
      ${row(t('开轮预算','Opening budget'),token(item.reservedRaw))}
      ${row(t('结算总锁仓','Final stake'),token(item.totalAcceptedStakeRaw))}
      ${row(t('可分奖金','Distributable'),token(item.allocatedRaw))}
      ${row(t('滚入下轮','Carried forward'),token(item.carryAfterRaw))}
      ${note(t('通关可分奖金最多为总锁仓的 5 倍。个人奖金按锁仓占比向下取整，实际到账另查钱包。','Rewards are capped at 5× the total stake. Each share rounds down. Check wallet receipts separately.'))}
    </details>
    <button class="btn wide" data-action="copy-report" data-id="${item.roundId}">${icon('copy',17)}${t('复制本轮战报 · 本机链接','Copy local report link')}</button>`,back);
  const wrap=document.querySelector('.replay');
  const run=wrap.querySelector('.btn'), grid=wrap.querySelector('.beats'), bars=[...grid.children];
  const modal=wrap.closest('dialog');
  const strip=modal.querySelector('.score .strip');
  let timer,index=11;
  function chooseHour(i){
    index=i;
    const candle=item.candles[i],count=item.candles.slice(0,i+1).filter(c=>c.qualified).length;
    wrap.querySelector('.hour-label').textContent=t('第 '+pad(i+1)+' 小时均价','Hour '+pad(i+1)+' average');
    wrap.querySelector('strong').textContent=usd(candle.twapPriceUsdE8);
    wrap.querySelector('.replay-gap').textContent=t('较目标价 ','vs target ')+(gaps[i]>0n?'+':'')+usd(gaps[i]);
    wrap.querySelector('.replay-status span').textContent=t('累计达标 '+count+' 小时',count+' h passed');
    wrap.querySelector('.replay-status b').textContent=candle.qualified?t('本小时达标','Target met'):t('本小时未达标','Target missed');
    wrap.querySelector('.replay-status b').classList.toggle('met',candle.qualified);
    bars.forEach((bar,n)=>{
      bar.setAttribute('aria-pressed',n===i);
      bar.tabIndex=n===i?0:-1;
      bar.classList.toggle('later',n>i);
      strip.children[n].classList.toggle('current',n===i);
    });
  }
  function stop() {
    clearTimeout(timer);timer=null;
    const label=index===11?t('回放','Replay'):t('继续','Resume');
    if(run.textContent!==label)run.innerHTML=icon('play',17)+label;
  }
  function step(){
    if(!modal.open||!wrap.isConnected||document.hidden) return stop();
    chooseHour((index+1)%12);
    if(index===11)stop();
    else timer=setTimeout(step,740);
  }
  run.onclick=()=>{
    if(timer)return stop();
    run.innerHTML=icon('pause',17)+t('暂停','Pause');
    step();
  };
  grid.onkeydown=e=>{
    const i=({Home:0,End:11,ArrowLeft:Math.max(0,index-1),ArrowRight:Math.min(11,index+1)})[e.key];
    if(i==null)return;
    e.preventDefault();chooseHour(i);stop();bars[i].focus();
  };
  grid.onclick=e=>{const b=e.target.closest('button');if(b){chooseHour(bars.indexOf(b));stop()}};
  strip.onclick=e=>{if(e.target.dataset.hour!=null){chooseHour(+e.target.dataset.hour);stop()}};
  grid.onpointerdown=e=>{if(e.isPrimary && !e.button){grid.setPointerCapture(e.pointerId);move(e)}};
  grid.onpointermove=e=>{if(grid.hasPointerCapture(e.pointerId))move(e)};
  function move(e){
    const box=grid.getBoundingClientRect();
    const next=Math.min(11,Math.max(0,Math.floor((e.clientX-box.left)*12/box.width)));
    if(next!==index || timer){chooseHour(next);stop()}
  }
  sheetSignal().addEventListener('abort',stop,{once:true});
  chooseHour(+hour);stop();
}
// Rebuild the current figures on return, keeping only the parent, tab and reading position.
const roundPages=new WeakMap();
function roundPage(key,el,from,bill) {
  const previous=roundPages.get(from);
  let view;
  if (key==='round-back') view=previous?.parent;
  else if (key==='metrics') view={key,tab:el?.dataset.key||'target',home:previous?.home};
  else {
    if(previous) {
      previous.scroll=from.parentElement.scrollTop;
      previous.focus=key;
    }
    view={key,parent:previous};
  }
  if(!view)return;
  if(from?.querySelector('.round-info'))view.home='round-info';
  const back=view.parent?'round-back':view.home||'';
  switch(view.key) {
    case 'inbox':
      state.seen=true;
      document.querySelector('.bell').classList.remove('unread');
      panels.inbox(bill);
      break;
    case 'metrics': panels.metrics(view.tab,back); break;
    case 'timeline': timeline(back); break;
    case 'rules': rules(back); break;
  }
  const sheet=document.querySelector('dialog[open] .sheet');
  roundPages.set(sheet,view);
  if (view.focus) {
    sheet.parentElement.scrollTop=view.scroll;
    sheet.querySelector('[data-action="'+view.focus+'"]')?.focus();
  } else if (el?.closest?.('.switcher')) {
    sheet.querySelector('.switcher [aria-pressed=true]').focus({preventScroll:true});
  }
}
function rules(back) {
  openModal(t('规则与风险','Rules and risks'),`
    ${roundGuide(t,row)}
    <article class="rule pool-guide">
      <details class="report-list"><summary>${t('奖池与结算 · 本地演示','Reward pool · Local demo')}${icon('chevronRight',17)}</summary>
        <section class="pool-fact"><b>${t('名额','Slots')}</b>${note(t(`本地演示共 ${num(fixture.config.scheduledRounds)} 个基础预算名额。还有本金锁仓且正常结算的轮次，无论通关与否都占一个名额。空轮和中止不占名额，预留预算原路退回。`,`This local demo has ${num(fixture.config.scheduledRounds)} base allocations. A round counts when it settles with a positive stake, pass or fail. Empty and aborted rounds return the reserved budget and use no slot.`))}</section>
        <section class="pool-fact"><b>${t('预算','Budget')}</b>${note(t('用户和团队的奖池分别计算。用还没分配的 A9 除以剩余名额，舍去零头。用户这份加上轮留下的 A9，就是本轮奖金预算。','Divide each pool’s remaining funds by the slots left and round down. Add the previous round’s savings to the user share to get this round’s bonus budget.'))}</section>
        <section class="pool-fact"><b>${t('分配','Split')}</b>${note(t('通关后按每人锁入的比例分奖金，舍去零头。大家最多分到总本金的 5 倍，多出的留给下轮。未通关没有奖金，预算的一半向上取整销毁，其余留给下轮。','On a pass, rewards are proportional to stake and each share rounds down. The total is capped at 5× the stake. Any excess carries over. On a miss, no rewards are allocated. Half the budget is burned, rounded up, and the rest carries over.'))}</section>
        <section class="pool-fact"><b>${t('结束','End')}</b>${note(t('名额用完后只分以前留下的 A9。用户奖励全部用完，冲关才结束。结束后仍能按原规则领取往期奖励和本金。','After the last slot, only funds saved from earlier rounds remain. Once the user pool runs out, rounds end. Earlier stakes and rewards remain claimable under the original rules.'))}</section>
        <section class="pool-fact"><b>${t('结算','Result')}</b>${note(t('均价在区块链外计算。管理方提交达标次数后，合约按这个数字结算。绿皮书和使用条款说明的是本地演示规则，尚未上线。','Managers calculate the average outside the blockchain and submit the number of hours that met the target. The contract uses this count. The Greenpaper and Terms cover this offline demo. These rules are not live.'))}</section>
      </details>
    </article>
    <div class="pair"><a class="btn" href="${paperPath(t)}">${icon('book',17)}${t('绿皮书','Greenpaper')}</a>
      <button class="btn primary" data-action="close">${t('知道了','Got it')}</button></div>`,back);
  markGuideStage();
}
function timeline(back){
  const {stakeOpenAt}=state.round;
  const auto=state.shared.world?.sim?.clock?.auto;
  const elapsed=now()-stakeOpenAt;
  const progress=Math.max(0,Math.min(100,elapsed/864));
  const stages=[
    ['0–6 h', t('开轮不足 6 小时入账','First 6 hours after opening'), t('未通关扣本金 5%','Lose 5% of principal on failure.')],
    ['6–24 h', t('开轮满 6 小时起入账','From 6 hours until staking closes'), t('未通关扣本金 10%','Lose 10% of principal on failure.')],
    ['24–36 h', t('冲价与结算','Challenge and settlement'),t('12 小时中至少 8 小时均价达标才通关，结束后结算。','At least 8 of 12 hourly averages must meet the target. Settlement follows the challenge.')]
  ];
  openModal(t('本轮进度','Round progress'),`
    <div class="time-progress">
      <div class="time-hero"><div><b></b><strong data-clock id="countdown-more">${countdown()}</strong></div><i class="instrument timer"></i></div>
      <div class="meter"${auto?' hidden':''}><i style="--progress:${progress}%"></i></div>
      ${auto?`<p class="hint">${t('上方是模拟倒计时。下方按标准轮次说明。','The timer uses simulation time. Standard round timings follow.')}</p>`:'<div class="between"><span>0 h</span><span>24 h</span></div>'}
    </div>
    ${stages.map(([time,title,explain])=>`<div class="phase"><strong>${time}</strong><div><b>${title}</b>
      <p class="hint">${explain}</p></div></div>`).join('')}
    ${note(t('锁仓后卡不退。提前解押扣 15% 本金，本轮不能再参加。','Used cards are not returned. Early exit costs 15% of principal and ends your entry for the round.'))}
    ${submit('rules',t('查看完整规则','Full rules'))}`,back);
  markTimelineStage();
}
function markTimelineStage() {
  const stage=state.shared.stage;
  const current=preOpen()?-1:stage==='price'?2:now()>=state.round.stakeCloseAt?-1:isEarly()?0:1;
  const sheet=document.querySelector('dialog[open] .sheet');
  sheet.querySelector('.time-hero b').textContent=state.shared.world?.sim?.clock?.auto?
    (preOpen()?t('距开轮','Starts in'):stage==='price'?t('距结算','Settles in'):stage==='settle'?t('距下轮','Next round'):t('锁仓剩余','Time left'))
    :current<0?t('等待确认','Pending'):t('锁仓剩余','Staking ends in');
  sheet.querySelector('.phase[aria-current]')?.removeAttribute('aria-current');
  sheet.querySelectorAll('.phase')[current]?.setAttribute('aria-current','step');
}
// Update only the receipt label. Keep expanded notes, scroll and keyboard focus intact.
function markGuideStage() {
  const guide=document.querySelector('dialog[open] .loss-guide');
  if (!guide) return;
  guide.querySelector('[aria-current]')?.removeAttribute('aria-current');
  guide.querySelector('.credit-tag')?.remove();
  const receipt=entry();
  if (receipt ? receipt.status!=='observation' : now()<state.round.stakeOpenAt || now()>=state.round.stakeCloseAt) return;
  const early=receipt ? receipt.isFirst6h : isEarly();
  const line=guide.querySelectorAll('.bill-row')[early?0:1];
  line.setAttribute('aria-current','true');
  const tag=document.createElement('small');
  tag.className='credit-tag';
  tag.textContent=receipt?t('本次锁仓','Your stake'):t('现在入账','If credited now');
  line.querySelector('span').prepend(tag);
}
export function refreshStage() {
  if (document.querySelector('dialog[open] #picked')) {
    refreshChoice();
  } else if (document.querySelector('dialog[open] [data-action="stake"]')) {
    review(true);
  } else if (document.querySelector('dialog[open] .time-progress')) {
    markTimelineStage();
  } else {
    markGuideStage();
  }
}

function inspectCard(tier,back='') {
  let index=tiers.indexOf(tier);
  openModal(nameOf(tier), `
    <div class="inspection">
      <button class="circle" aria-label="${t('上一级','Previous tier')}">${icon('chevronRight')}</button>
      <div class="display-card"></div>
      <button class="circle" aria-label="${t('下一级','Next tier')}">${icon('chevronRight')}</button>
    </div>
    <div class="card-rail">${tiers.map((n,i)=>`<button data-index="${i}">${n}</button>`).join('')}</div>
    <div class="specs" aria-live="polite"></div>`+
    note(t('卡里没有 A9。参赛时需自备等额 A9。','Cards grant entry capacity. Supply your own A9 to enter.'))+
    '<div class="pair card-actions"></div>',back);
  const sheet=document.querySelector('dialog .sheet');
  const stage=sheet.querySelector('.inspection');
  const [prev,next]=stage.querySelectorAll('button');
  const rail=sheet.querySelector('.card-rail');
  const change=by=>{
    index=(index+by+tiers.length)%tiers.length;
    const level=tiers[index];
    sheet.querySelector('h2').textContent=nameOf(level);
    stage.querySelector('.display-card').innerHTML=`<div class="big-card" style="--dir:${by||1}">${card(level)}</div>`;
    const count=owned().filter(x=>x.tier===level).length;
    const trading=owned().some(c=>c.tier===level&&c.tradable);
    sheet.querySelector('.specs').innerHTML=row(t('每张可锁仓','Entry per card'),priceOf(level)+' A9')+
      row(t('可用数量','Available'),count)+(level==='T1'?row(t('其中新人 T1','Starter T1'),state.shared.starter.owned+' · '+t('新人卡每轮限 1 张','1 per round')):'');
    [...rail.children].forEach((node,i)=>node.setAttribute('aria-pressed',i===index));
    stage.dataset.rank=level;
    illuminate(stage.querySelector('.display-card'),level,{swipe:true});
    const order=view=>'market?tab=trade&view='+view+'&tier='+level;
    sheet.querySelector('.card-actions').innerHTML=(trading?link(order('sell'),t('去寄售','Sell')):'')+link(order('buy'),t('去买卡','Buy cards'));
    sheet.querySelector('.card-actions a:last-child').classList.add('primary');
  };
  rail.onclick=e=>{if(e.target.hasAttribute('data-index'))change(Number(e.target.dataset.index)-index)};
  prev.onclick=()=>change(-1);
  next.onclick=()=>change(1);
  sheet.onkeydown=e=>{
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      e.preventDefault();
      change(e.key==='ArrowLeft'?-1:1);
      if(rail.contains(e.target))rail.children[index].focus();
    }
  };
  const surface=stage.querySelector('.display-card');
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  let start,frame;
  function release() {
    start=null;
    cancelAnimationFrame(frame);
    surface.classList.remove('dragging');
    surface.style.transform='';
  }
  stage.onpointermove=e=>{
    if(reduce.matches||(!start&&e.pointerType!=='mouse')) return;
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      const box=stage.getBoundingClientRect();
      const x=(e.clientX-box.left)/box.width-.5;
      const y=(e.clientY-box.top)/box.height-.5;
      const dx=start?Math.min(45,Math.max(-45,(e.clientX-start[0])*.41)):0;
      surface.style.transform=`perspective(540px) translateX(${dx}px) rotateY(${x*26}deg) rotateX(${-y*20}deg)`;
    });
  };
  stage.onpointerleave=()=>{if (!start) release()};
  stage.onpointerdown=e=>{
    if(e.target.closest('button') || !e.isPrimary) return;
    start=[e.clientX,e.clientY];
    surface.classList.add('dragging');
    stage.setPointerCapture(e.pointerId);
  };
  stage.onpointercancel=release;
  stage.onpointerup=e=>{
    if(!start || !e.isPrimary) return;
    const dx=e.clientX-start[0], dy=e.clientY-start[1];
    release();
    if(Math.abs(dx)>Math.max(32,Math.abs(dy)*1.4)) change(dx<0?1:-1);
  };
  change(0);
}
// Retain only navigation state. Amounts are read again and no confirmation can be replayed.
const vaultPages=new WeakMap();
function vaultPage(key,el,from) {
  const previous=vaultPages.get(from);
  const reveal=el?.hasAttribute?.('data-review');
  let view;
  if(key==='vault-back')view=previous?.parent;
  else if(reveal)view=previous;
  else {
    if(previous){
      previous.day=from.querySelector('.release input')?.valueAsNumber;
      previous.scroll=from.parentElement.scrollTop;
      previous.focus=[...from.querySelectorAll('button')].indexOf(el);
    }
    const address=el?.dataset.ticket ?? el?.closest?.('.claim')?.dataset.ticket ??
      (key==='details' ? entry()?.id : previous?.address);
    view={key,address,mode:el?.dataset.key,parent:previous,home:from?.querySelector('.vault-info')?'vault-info':''};
  }
  if(!view)return;
  key=view.key;
  const back=view.parent?'vault-back':view.home;
  const b=ticket(undefined,view.address);
  if(key!=='details')view.address??=b?.ticketAddress;
  if((key==='claim' && !b?.canClaim) || (key==='precision' && view.mode!=='funds' && !b) ||
    (key==='vesting' && (!b || b.pending || b.totalRewardRaw==='0'))) {
    return toast(t('当前没有可核对的奖金','No reward to review'));
  }
  if(state.masked && (key==='details'||key==='claim') && !reveal && !view.reviewed){
    const title=key==='claim'?t('核对领取','Review claim'):t('冲关记录','Quest pass');
    openModal(title,`<div class="reveal-note">${icon('concealed',28)}
      <h3>${t('金额已隐藏','Amounts hidden')}</h3>
      <p class="hint">${t('仅在本次核对时显示金额，金库仍保持隐藏。','Show amounts for this review only. Your vault will stay hidden.')}</p></div>
      <button class="btn primary wide" data-action="${key}" data-review>${t('显示金额并核对','Show amounts for review')}</button>`,back);
  }
  else {
    if(reveal)view.reviewed=true;
    switch(key) {
      case 'precision': if(state.masked)return; panels.precision(b,view.mode); break;
      case 'records': panels.records(b,back); break;
      case 'details': details(view.address,b,back); break;
      case 'vesting': panels.vesting(b,back,view.day); break;
      case 'claim': panels.claim(b,back); break;
      case 'exit': {
        const c=entry();
        if(c?.status!=='observation' || c.id!==view.address || now()>=state.round.stakeCloseAt)return;
        panels.exitQuote(c,back);
        break;
      }
    }
  }
  const sheet=document.querySelector('dialog[open] .sheet');
  if(!sheet || sheet===from)return;
  if(view.address)sheet.dataset.ticket=view.address;
  vaultPages.set(sheet,view);
  if(view.focus>=0) {
    sheet.parentElement.scrollTop=view.scroll;
    sheet.querySelectorAll('button')[view.focus]?.focus({preventScroll:true});
  }
}
export async function action(key,el,hour){
 try{return await applyAction(key,el,hour)}
 catch(e){toast(e.message||t('请先刷新核对记录','Refresh to verify'))}
}
async function applyAction(key, el, hour) {
  const {tier, id} = el?.dataset || {};
  const from=el?.closest?.('.sheet');
  if(['precision','records','details','vesting','claim','exit','vault-back'].includes(key))return vaultPage(key,el,from);
  switch(key){
    case 'close': return closeModal();
    case 'lang':
      toggleLanguage(); return profile();
    case 'theme':
      applyTheme(document.documentElement.dataset.theme==='dark'?'light':'dark',true);
      render(); return profile();
    case 'profile': return profile();
    case 'inbox':
    case 'metrics':
    case 'timeline':
    case 'rules':
    case 'round-back':
      return roundPage(key,el,from,ticket());
    case 'choose': chosen=[]; return choose();
    case 'edit': {
      choose();
      const last=selected().at(-1);
      if(last)document.querySelector(`[data-group="${last.tier}"] button:enabled`)?.focus();
      return;
    }
    case 'unpick': {
      const tier=selected().find(c=>c.cardId===id)?.tier;
      chosen=chosen.filter(c=>c!==id);
      refreshChoice();
      document.querySelector(`[data-action="plus"][data-tier="${tier}"]`)?.focus();
      return;
    }
    case 'plus':
    case 'minus': {
      const item=key==='minus' ? selected().reverse().find(x=>x.tier===tier)
        : owned().find(x=>x.tier===tier && !chosen.includes(x.cardId) && (x.sourceKind!=='NEWBIE_FREE'||!selected().some(c=>c.sourceKind==='NEWBIE_FREE')));
      if (!item) return;
      if (key==='plus') {
        if (chosen.length>=3) return;
        chosen.push(item.cardId);
      }
      else chosen=chosen.filter(x=>x!==item.cardId);
      refreshChoice();
      return;
    }
    case 'start-joint':
      await joint('start'); render(); return choose();
    case 'team-accept':{
      const link=new URLSearchParams(location.hash.split('?')[1]);
      const teamId=link.get('teamId'),name=link.get('create');
      if(teamId)await joint('join',{teamId});
      else if(name)await joint('create',{name});else return;
      history.replaceState(null,'',location.pathname+'#/team');
      render();toast(t('战队已同步至 T9','Squad synced to T9'));return;
    }
    case 'review': return review();
    case 'stake': {
      const cards=selected();
      const reviewedEarly=el.dataset.early==='true';
      if (el.dataset.early!==String(isEarly())) return review(true);
      if (!mayStake(cards) || el.hasAttribute('data-recheck')) return review();
      // Preserve the rate the user reviewed, even if the clock crosses the cutoff during this click.
      const cert=state.shared.standalone
        ? demo.demoFundsStake(state,null,{amountRaw:stake(cards).toString(),cardIds:chosen,inFirst6h:reviewedEarly})
        : await joint('stake',{amount:stake(cards).toString(),ids:chosen,early:reviewedEarly});
      if (!cert) return reviewedEarly!==isEarly() ? review(true) : choose();
      chosen=[]; render();
      return openModal(t('模拟锁仓成功','Demo stake complete'),passStub(cert)+
        note(t('已参加本轮，冲价结束并结算后才有结果。','Entry recorded. Waiting for observation and settlement.'))+
        submit('details',t('查看锁仓记录','View stake'))+(state.shared.standalone?'':'<a class="joint-link" href="/#team">'+t('返回 T9 查看首冲榜','View T9 leaderboard')+'</a>'));
    }
    case 'exit-now':
      if(!from?.isConnected || from.dataset.ticket!==entry()?.id ||
        now()>=state.round.stakeCloseAt || !await joint('exit',{round:stats.roundId}))return;
      closeModal(); render(); return toast(t('模拟解押完成','Demo exit complete'));
    case 'claim-now': {
      // A later second remains available for the next claim. Never select another ticket.
      const cutoff=Number(el.dataset.cutoff);
      const address=vaultPages.get(from)?.address;
      if(!from?.isConnected || !address || address!==from.dataset.ticket ||
          !Number.isSafeInteger(cutoff) || cutoff>now())return;
      const b=ticket(cutoff,address);
      if(!b?.canClaim || el.dataset.total!==b.claimableTotalRaw) {
        closeModal(); render(); return toast(t('冲关记录有变化，请重新核对','Pass changed. Review again.'));
      }
      if(!await joint('claim',{address:b.ticketAddress,cutoff:b.asOf,total:b.claimableTotalRaw}))return;
      render();
      return panels.claimReceipt(b);
    }
    case 'card': return inspectCard(tier,from?.querySelector('.vault-info')?'vault-info':'');
    case 'report': return report(id,from?.querySelector('.round-info')?'round-info':
      from?.querySelector('.return[data-action="round-info"]')?'round-history':from?'history':'',hour);
    case 'copy-report': {
      const round=reports.find(r=>String(r.roundId)===id);
      if(!round)return;
      const url=new URL(location.pathname,location.origin);
      url.searchParams.set('lang',t('zh','en'));
      url.hash='/round?panel=report&roundId='+round.roundId;
      return copyText(url.href);
    }
    case 'round-history':
    case 'history': return openModal(t('往期战报','Past rounds'),reports.map(r=>
      `<button class="report-tile" data-action="report" data-id="${r.roundId}"><span class="between">${roundName(r.roundId)}<b>${r.qualifiedCandles} / 12 ${icon('chevronRight',17)}</b></span>${candleStrip(r)}
      <small class="between">${t('目标价','Target')} ${usd(r.targetPriceUsdE8)}<b>${r.qualifiedCandles>=8?t('通关','Passed'):t('未通关','Missed')}</b></small></button>`).join('')+
      note(reports.length?t('点色块看小时均价。绿色达标，斜纹未达标。','Tap for the hourly average. Green marks a hit and stripes mark a miss.'):t('还没有战报。本轮结算后，这里会显示每小时均价和通关结果。','No reports yet. Results appear here after settlement.')),
      key==='round-history'||from?.querySelector('.round-info')?'round-info':'');
    case 'avatars': return chooseFace();
    case 'poster': return poster('profile');
    case 'invite': return poster('');
    case 'copy': return copyText(state.user.referralCode);
  }
}
