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

function facts(mini) {
  return `<section class="quest-facts" aria-label="${t('本轮数据','Round data')}">
    ${[
      ['trophy',raw(fixture.detail.rewardBudgetRaw),t('本轮预算','Round budget')],
      ['layers',raw(total()),t('本轮锁仓','Staked')]
    ].map(([key,value,label])=>`<button class="tile" data-action="metrics" data-key="${key}" aria-haspopup="dialog">
      ${mini?`<i class="instrument ${key}" aria-hidden="true"></i>`:''}
      <span>${label}${mini?icon('chevronRight',14):''}</span>
      <span>${mini?metricValue(value):`<strong>${value}</strong> A9`}</span></button>`).join('')}
  </section>`;
}

function stakePanel(participation,closed,mini) {
  const exited = participation?.status === 'exited';
  const action = participation ? 'details' : closed?'metrics':'choose';
  const qty = owned().length;
  const early = participation ? participation.isFirst6h : isEarly();
  const cards=t(`可用 ${qty} 张卡`,`${qty} ${qty===1?'card':'cards'} available`);
  const prompt = participation
    ? `${state.masked?'••••••':raw(participation.amountRaw)} A9 · ${exited?t('已提前解押','Exited'):t('已锁仓','Staked')}`
    : (mini?`<span class="available-cards">${cards}</span> `:cards)+
      `<span class="entry-limit">${t('每轮限一次','Once per round')}</span>`;
  const fee=t('自备等额 A9 和 GRAM 网络费','Match in A9 + GRAM for fees');
  const risk = exited ? t('本轮已解押，无法再次参与。','Exited this round. Re-entry unavailable.')
    : closed ? t('锁仓已结束，等待本轮结果。','Staking closed. Awaiting results.')
    : `<span>${t('未通关扣','Failure loss')} <b data-rate>${early?5:10}%</b></span>
       <span>${t('提前解押扣','Early exit loss')} <b>15%</b></span>`;
  const terms=participation?'':`<span>${fee}<span class="entry-detail">${t(' · 锁仓后卡不退',' · No card returns')}</span></span>`;
  const loss=`<button class="entry-risk" data-action="rules" aria-haspopup="dialog">${icon('shieldAlert',17)}
      <small>${risk}</small>${icon('chevronRight',16)}
    </button>`;
  const primary=`<button class="btn primary" aria-haspopup="dialog" data-action="${action}"${mini?' aria-describedby="entry-terms"':''}>
      ${participation ? t('查看凭证','View pass') : closed ? t('锁仓已结束','Staking ended') : t('选择冲关卡','Choose cards')}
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
  return `<section class="panel past">
    <div class="between"><h2>${t('往期战报','Past rounds')}</h2><button data-action="history" class="all-rounds" aria-label="${t('查看所有战报','All reports')}">${t('全部','All')}${icon('chevronRight',16)}</button></div>
    ${reports.map(r => `<button class="history-item" data-action="report" data-id="${r.roundId}">
      <span>${roundName(r.roundId)}</span>${candleStrip(r)}<b>${r.qualifiedCandles}<span> / 12</span></b>
    </button>`).join('')}
    <div class="legend"><small>${t('点选色块查看小时均价','Hourly prices')}</small><span><i class="miss"></i>${t('未达标','Missed')}</span><span><i class="pass-hour"></i><i class="high"></i>${t('达标','Passed')}</span></div>
  </section>`;
}

function miniTiming(name,closed) {
  return `<div class="round-timing">
    <button class="ticket-info status" data-action="timeline" aria-haspopup="dialog">
      <strong>${name}</strong>
      <span class="ticket-phase"><i></i>${closed?t('待核验','Pending'):t('锁仓剩余','Stake within')}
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
      ${ticketArt(name,closed?t('待核验','Pending'):t('锁仓期','Staking'),
        t('锁仓剩余','Staking ends in'),countdown(),'data-action="timeline"',art)}
      ${chart()}${stakePanel(current,closed,false)}
      ${historyPanel()}${facts(false)}
    </div>`;
}
