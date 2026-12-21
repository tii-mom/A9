// A standalone rules exercise. No prices, accounts, remote reads, storage or reward path.
import {icon} from '../js/primitives.js';

export function practice(t, choice) {
  const reveal = ['pass','miss','skip'].includes(choice);
  const title = !reveal ? t('猜最后一格','Guess the last hour')
    : choice === 'pass' ? t('猜对了，刚好通关！','Correct! Just enough to pass')
    : choice === 'miss' ? t('没猜中，最后一格达标了','The last hour saved the round')
    : t('最后一格达标，通关！','The last hour made it a pass');
  // The seven marked hours belong only to this puzzle, never to a round.
  const tiles = [true,false,true,true,false,true,true,false,true,false,true,reveal];
  const cells = tiles.map((hit,i) => i === 11 && !reveal ? '<i class="unknown">?</i>'
    : hit ? `<i class="hit">${icon('check',15)}</i>` : `<i>${icon('minus',13)}</i>`).join('');
  const rules = [
    [t('通关 · 至少 8 格','Pass · 8 or more hits'),100],
    [t('未通关 · 前 6 小时入账','Miss · before hour 6'),95],
    [t('未通关 · 满 6 小时起入账','Miss · from hour 6'),90],
    [t('锁仓期提前解押','Early exit during staking'),85],
    [t('技术中止 · 有效本金','Technical abort · eligible stake'),100]
  ];
  const result = `<h3>${t('假设锁入 100 A9，能退多少本金？','How much of a 100 A9 stake comes back?')}</h3>
    <dl class="practice-refunds">${rules.map(([label,refund])=>
      `<div><dt>${label}${refund < 100 ? ` · −${100-refund}%` : ''}</dt><dd>${refund} A9</dd></div>`).join('')}</dl>
    <p>${t('通关结算后可领回本金和 20% 的个人奖金。其余 80% 在 14 天内逐秒解锁。','On a pass, claim your stake and 20% of your reward at settlement. The other 80% unlocks every second over 14 days.')}</p>
    <p>${t('锁仓消耗冲关卡，网络费另付 GRAM。技术中止时请核对卡片和费用记录。','Staking uses cards. GRAM network fees apply. Check your records after a technical abort.')}</p>
    <div class="pair"><button class="btn" data-practice="again">${t('再猜一次','Try again')}</button>
    <button class="btn" data-action="close">${t('完成练习','Finish')}</button></div>
    <a class="btn primary practice-shop" href="#/market">${t('去宝箱商城','Explore chests')} ${icon('chevronRight',17)}</a>`;
  const guess = `<h3>${t('只差一格，这轮能过吗？','One more hit needed. Will this round pass?')}</h3>
    <div class="pair"><button class="btn primary" data-practice="pass">${t('能过','Pass')}</button>
      <button class="btn" data-practice="miss">${t('不能','Miss')}</button></div>
    <button class="practice-skip" data-practice="skip">${t('直接看结果','Show the result')} ${icon('chevronRight',16)}</button>`;
  return [title,`<section class="practice" ${reveal?'data-practice-result':''}>
    <div class="practice-board">
      <div class="between"><span>${t('模拟练习','Simulation')}</span><span>${icon('timer',16)} ${t('约 30 秒','~30 sec')}</span></div>
      <div class="practice-score"><strong>${reveal?8:7}</strong> / ${reveal?12:11} ${t('小时达标','hours on target')}</div>
      <div class="practice-hours" aria-hidden="true">${cells}</div>
      <p>${t('每格代表 1 小时。均价达到目标就亮一格，12 格中亮满 8 格就通关。','Each tile lights up if the hourly average reaches the target. Light up 8 of 12 to pass.')}</p>
    </div><p class="practice-note">${t('模拟练习 · 无需钱包 · 不消耗真实资产 · 不发奖','Simulation · No wallet, real funds or rewards')}</p>
    ${reveal?result:guess}</section>`];
}
