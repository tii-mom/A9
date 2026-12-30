import {preOpen} from './joint.js';
import { chart } from './chart.js';
import { questHeading, ticketArt } from './primitives.js';
import { raw, state, t, icon, card, owned, entry, total, now, countdown, reports, candleStrip,
  fixture, roundName, passStub, isEarly, phoneLayout, infoButton, openModal } from './ui.js';

export {draw, switchChart} from './chart.js';

// Style the decimal part without rounding, converting to Number or changing copyable text.
function metricValue(value) {
  const [whole,fraction]=value.split('.');
  return `<strong>${whole}${fraction?`<small>.${fraction}</small>`:''}</strong> <em>A9</em>`;
}

// The active step is supplied by the joint ledger. Never infer settlement from the client clock.
function roundPhase(closed) {
  if(preOpen()) return [t('准备中','Waiting'), t('距开轮','Starts in')];
  if(state.shared.stage==='price')return [t('冲价中','Pricing'),t('距结算','Settles in')];
  if(state.shared.stage==='settle')return [t('已结算','Settled'),t('距下轮','Next round')];
  return closed?[t('已结束','Closed'),t('锁仓结束','Closed')]:[t('锁仓中','Staking'),t('锁仓剩余','Time left')];
}

function facts(mini) {
  return `<section class="quest-facts" aria-label="${t('本轮数据','Round data')}">
    ${[
      ['trophy',raw(fixture.detail.rewardBudgetRaw),t('本轮预算','Round budget')],
      ['layers',raw(total()),t('本轮锁仓','Staked')]
    ].map(([key,value,label])=>`<button class="tile" data-action="metrics" data-key="${key}" aria-haspopup="dialog">
      ${mini?`<i class="instrument ${key}" aria-hidden="true"></i>`:''}
      <span>${label}${mini?icon('chevronRight',14):''}</span>
      <span>${metricValue(value)}</span></button>`).join('')}
  </section>`;
}

function stakePanel(participation,closed,mini) {
  const exited = participation?.status === 'exited';
  const settled=state.shared.stage==='settle';
  const outcome=participation?.status==='settled'?t('已通关','Passed'):participation?.status==='failed'?t('未通关','Missed'):t('已锁仓','Staked');
  const wait=preOpen();
  const action = participation ? 'details' : closed?'metrics':'choose';
  const qty = owned().length;
  const early = participation ? participation.isFirst6h : isEarly();
  const obtain=!qty && !closed && !participation;
  const newcomer=state.shared.newbie===false;
  const cards=obtain
    ? `<a class="get-pass" href="${newcomer?'/#me':'#/market?tab=trade&view=buy&tier=starter'}">${newcomer?t('去 T9 领 20 张卡','Get 20 in T9'):t('去市场选卡','Find cards')}${icon('arrowRight',15)}</a>`
    : t(`可用 ${qty} 张卡`,`${qty} ${qty===1?'card':'cards'} available`);
  const prompt = participation
    ? `${settled||exited?t('原本金 ','Original '):''}${state.masked?'••••••':raw(participation.amountRaw)} A9 · ${exited?t('已提前解押','Exited'):outcome}`
    : (mini?`<span class="available-cards">${cards}</span> `:cards)+
      `<span class="entry-limit">${t('每轮 1 次 · 选 1–3 张','Once per round')}</span>`;
  const fee=t('自备等额 A9 和 GRAM 网络费','Match A9 + GRAM fees');
  const risk = wait?t('开轮后停止红包助力','Assists close at round start'):exited ? t('本轮已解押，无法再次参与。','Exited this round. Re-entry unavailable.')
    : settled ? t('本轮已结算，可在金库查看。','Round settled. See your vault.')
    : closed ? t('选卡已截止，冲价结束后结算。','Staking closed. Awaiting results.')
    : `<span>${t('未通关扣','Failure loss')} <b data-rate>${early?5:10}%</b></span>
       <span>${t('提前解押扣','Early exit loss')} <b>15%</b></span>`;
  const terms=participation?'':`<span>${fee}<span class="entry-detail">${t(' · 锁仓后不退卡',' · No card returns')}</span></span>`;
  const loss=`<button class="entry-risk" data-action="rules" aria-haspopup="dialog">${icon('shieldAlert',17)}
      <small>${risk}</small>${icon('chevronRight',16)}
    </button>`;
  const primary=`<button class="btn primary" aria-haspopup="dialog" data-action="${action}"${mini?' aria-describedby="entry-terms"':''}>
      ${participation ? exited?t('查看解押记录','Exit record'):settled?t('查看本轮结算','Round result'):t('查看锁仓记录','View stake') : closed ? t('锁仓已结束','Staking ended') : wait?t('开启模拟锁仓并选卡','Start demo round'):t('选择冲关卡','Choose cards')}
      ${icon('arrowRight',20)}
    </button>`;
  // Choosing opens the picker. Keep the cost and current loss rates attached to this step.
  if(mini) return `<section class="participate quest-entry">
    <div class="entry-info"><strong>${prompt}</strong></div>
    ${primary}
    <div id="entry-terms">${terms}${loss}</div>
  </section>`;
  return `<section class="participate quest-entry">
    <div class="entry-info"><strong>${icon('cards',20)}${prompt}</strong>${terms}</div>
    ${loss}${primary}
  </section>`;
}

function historyPanel(){
  // Avoid an empty legend before the first report. Keep both history and timeline actions.
  if(!reports.length){
    const steps=[t('准备','Ready'),t('锁仓','Stake'),t('冲价','Price'),t('结算','Settle')];
    const index=preOpen()?0:['lock','price','settle'].indexOf(state.shared.stage)+1;
    return `<section class="panel past progress-overview">
      <div class="between"><h2>${t('本轮进度','Round progress')}</h2>
        <button data-action="history" class="all-rounds" aria-haspopup="dialog">${t('往期战报','Past rounds')}${icon('chevronRight',16)}</button>
      </div>
      <button class="quest-route" data-action="timeline" aria-haspopup="dialog">
        ${steps.map((label,i)=>`<span ${i===index?'aria-current="step"':i<index?'class="done"':''}><i aria-hidden="true"></i>${label}</span>`).join('')}
      </button>
      <p>${t('结算后可查看每小时均价和通关结果。','See hourly averages and the result after settlement.')}</p>
    </section>`;
  }
  return `<section class="panel past">
    <div class="between"><h2>${t('往期战报','Past rounds')}</h2><button data-action="history" class="all-rounds" aria-label="${t('查看所有战报','All reports')}">${t('全部','All')}${icon('chevronRight',16)}</button></div>
    ${reports.map(r => `<button class="history-item" data-action="report" data-id="${r.roundId}">
      <span>${roundName(r.roundId)}</span>${candleStrip(r)}<b>${r.qualifiedCandles}<span> / 12</span></b>
    </button>`).join('')}
    <div class="legend"><small>${t('点色块查看小时均价','Hourly prices')}</small><span><i class="miss"></i>${t('未达标','Missed')}</span><span><i class="pass-hour"></i><i class="high"></i>${t('达标','Passed')}</span></div>
  </section>`;
}

function miniTiming(name,closed) {
  const [phase,caption]=roundPhase(closed);
  return `<div class="round-timing">
    <button class="ticket-info status" data-action="timeline" aria-haspopup="dialog">
      <strong>${name}</strong>
      <span class="ticket-phase"><i></i>${state.shared.world?.sim?.clock?.auto?caption:phase}
        <b id="timer">${countdown()}</b>${icon('chevronRight',15)}
      </span>
    </button>
  </div>`;
}

function roundHeading(name,inSheet=false) {
  const practice=`<button class="try-round" data-action="practice" aria-haspopup="dialog"
    aria-label="${t('30 秒免费试玩，无需钱包','Try a free 30-second round without a wallet')}">
    <span>${icon('play',14)}${t('30 秒试玩','Try 30s')}</span></button>`;
  return questHeading(t,name,practice,inSheet);
}

export function openRoundInfo() {
  const name=roundName(fixture.detail.roundId);
  openModal(name+' · '+t('冲关详情','Quest details'),
    `<div class="quest-grid mini-round round-info">${roundHeading(name,true)}${facts(true)}${historyPanel()}</div>`);
}

export function dashboard() {
  const mini=document.documentElement.dataset.surface==='mini';
  const name=roundName(fixture.detail.roundId);
  const closed=state.round.stakeCloseAt<=now();
  const current=entry();
  const [phase,caption]=roundPhase(closed);
  const art=current ? `<div class="ticket-stub" aria-hidden="true">${passStub(current,state.masked)}</div>` :
    `<div class="fan" aria-hidden="true">${['T1','T3','T2'].map(card).join('')}</div>`;
  const phone=mini && phoneLayout();
  const heading=phone?`<div class="quest-heading">
    <h1>${name} ${t('冲关','Quest')}</h1>
    ${infoButton('round-info','trophy',t('本轮详情','Round details'))}
  </div>`:roundHeading(name);
  // The deck is a sibling of the chart so both the deck and the picker slide on expansion.
  if(mini) return `<div class="quest-grid mini-round">
    ${miniTiming(name,closed)}${chart(true)}
    <div class="ticket-hero quest-art quest-stage" aria-hidden="true">${art}</div>
    ${stakePanel(current,closed,true)}${heading}${phone?'':facts(true)+historyPanel()}
  </div>`;
  return `${heading}
    <div class="quest-grid">
      ${ticketArt(name,phase,preOpen()&&!state.shared.world?.sim?.clock?.auto?t('模拟轮次','Simulation'):caption,countdown(),'data-action="timeline"',art)}
      ${chart()}${stakePanel(current,closed,false)}
      ${historyPanel()}${facts(false)}
    </div>`;
}
