import { icon, modal, openModal, roundName, t, usd } from './ui.js';
import css from './practice.css';
import {demoRoundReport} from './demo-history.js';

const style = document.createElement('style');
style.textContent = css;
document.head.append(style);

// Replay the same published demo puzzle for every visitor, independent of their account.
const round = demoRoundReport(1);

function board(revealed) {
  const cells = round.candles.map((hour, index) => {
    if (!revealed && index === round.candles.length - 1) return '<i class="unknown">?</i>';
    return hour.qualified ? `<i class="hit">${icon('check', 15)}</i>` : `<i>${icon('minus', 13)}</i>`;
  });
  const hours = revealed ? round.candles : round.candles.slice(0, -1);
  const hits = hours.filter(hour => hour.qualified).length;
  return `<div class="practice-board">
    <div class="between">
      <span>${roundName(round.roundId)} · ${t('练习样本','Practice sample')}</span>
      <span>${icon('timer',16)} ${t('约 30 秒','~30 sec')}</span>
    </div>
    <div class="practice-score"><strong>${hits}</strong> / ${hours.length} ${t('小时达标','hours on target')}</div>
    <div class="practice-hours" aria-hidden="true">${cells.join('')}</div>
    <p>${revealed
      ? `${t('最后一小时均价','Last hourly average')} <b>${usd(round.candles.at(-1).twapPriceUsdE8)}</b><br>
        ${t('目标价','Target')} <b>${usd(round.targetPriceUsdE8)}</b>`
      : t('每格 1 小时，均价达标就点亮。12 格亮满 8 格就通关。','Each tile lights up if the hourly average reaches the target. Light up 8 of 12 to pass.')}</p>
  </div>`;
}

export function openPractice(back='') {
  openModal(t('猜最后一格','Guess the last hour'), `
    <section class="practice">
      ${board(false)}
      <h3>${t('最后 1 小时，能凑满 8 格吗？','One more hit needed. Will this round pass?')}</h3>
      <p>${t('仅练习 · 无需钱包，不扣钱，不发奖。','No wallet needed. No charges or prizes.')}</p>
      <div class="pair">
        <button class="btn primary" data-practice="pass">${t('能通关','Pass')}</button>
        <button class="btn" data-practice="miss">${t('不能通关','Miss')}</button>
      </div>
      <button class="practice-skip" data-practice="skip">${t('直接看结果','Show the result')} ${icon('chevronRight',16)}</button>
    </section>`,back);
  for (const button of modal.querySelectorAll('[data-practice]')) {
    button.onclick = () => reveal(button.dataset.practice,back);
  }
}

function reveal(choice,back) {
  const title = choice === 'pass' ? t('猜对了，刚好通关！','Correct! Just enough to pass')
    : choice === 'miss' ? t('没猜中，最后一格达标了','The last hour saved the round')
    : t('试玩通关 · 最后一格达标','The last hour made it a pass');
  openModal(title, `
    <section class="practice" data-practice-result>
      ${board(true)}
      <h3>${t('示例 · 锁仓 100 A9 能退多少？','How much of a 100 A9 stake comes back?')}</h3>
      <dl class="practice-refunds">
        <div><dt>${t('通关 · 至少 8 格','Pass · 8 or more hits')}</dt><dd>100 A9</dd></div>
        <div><dt>${t('未通关 · 开轮未满 6 小时入账','Miss · credited before hour 6')}</dt><dd>95 A9</dd></div>
        <div><dt>${t('未通关 · 满 6 小时起入账','Miss · credited from hour 6')}</dt><dd>90 A9</dd></div>
        <div><dt>${t('锁仓期提前解押','Early exit during staking')}</dt><dd>85 A9</dd></div>
        <div><dt>${t('技术中止 · 有效本金','Technical abort · eligible stake')}</dt><dd>100 A9</dd></div>
      </dl>
      <p>${t('通关可领全部本金和 20% 奖金，余下奖金分 14 天逐秒解锁。奖金取决于预算和锁仓占比。','On a pass, claim your stake and 20% of your reward at settlement. The rest unlocks every second for 14 days. Rewards depend on the budget and your share of the stake.')}</p>
      <p>${t('锁仓后卡不退，网络费另付 GRAM。技术中止时，卡和费用请查记录。','Staking uses up cards. Network fees cost extra in GRAM. Check the records for cards and fees after an abort.')}</p>
      <div class="pair">
        <button class="btn" data-practice="again">${t('再试一轮','Try again')}</button>
        <button class="btn primary" data-practice="copy">${icon('copy',17)} ${t('复制练习链接','Copy link')}</button>
      </div>
      <p class="practice-note" role="status">${t('本机演示 · 不涉及真实资产或奖励','Local demo · No real funds or rewards')}</p>
    </section>`,back);
  modal.querySelector('[data-practice="again"]').onclick = () => openPractice(back);
  modal.querySelector('[data-practice="copy"]').onclick = copyPractice;
}

async function copyPractice(event) {
  const practice = event.currentTarget.closest('.practice');
  const note = practice.querySelector('.practice-note');
  const link = new URL('./', location.href);
  link.searchParams.set('lang', t('zh','en'));
  link.hash = '/round?panel=practice';
  try {
    await navigator.clipboard.writeText(link.href);
    note.textContent = t('已复制本机练习链接，不含个人资料。','Local practice link copied. No personal data included.');
  } catch {
    if (!modal.open || !practice.isConnected) return;
    const field = practice.querySelector('textarea') || document.createElement('textarea');
    field.readOnly = true;
    field.setAttribute('aria-label', t('本机练习链接','Local practice link'));
    field.value = link.href;
    note.textContent = t('请手动复制本机练习链接。','Select and copy the local practice link.');
    practice.append(field);
    field.focus();
    field.select();
  }
}
