import {icon} from './primitives.js';

// Standard timing only. Testnet reports its independently verified periods above this guide.
export function roundGuide(t, row) {
  return `<section class="rule loss-guide">
    <h3>${icon('shieldAlert',18)}${t('会损失多少本金？','How much could I lose?')}</h3>
    <p>${t('未通关时，按开轮后每笔本金的入账时间分档：不足 6 小时入账按 5%，刚好满 6 小时及之后入账按 10%；同一凭证跨两段入账的，各段分别计算。','If the round fails, each deposit is tiered by when it was credited after the round opened: less than 6 hours loses 5%, and at hour 6 or later (including exactly at hour 6) loses 10%. Deposits in both tiers on one ticket are calculated separately.')}</p>
    ${row(t('开轮后不足 6 小时入账','Credited before hour 6'),'5%')}
    ${row(t('开轮满 6 小时起入账','Credited at hour 6 or later'),'10%')}
    ${row(t('锁仓期内提前解押','Early exit during staking'),'15%')}
    <p class="card-final">${t('锁仓后卡不退。提前解押后，本轮不能再参加。','Used cards are not returned. If you exit early, you can’t re-enter this round.')}</p>
  </section>
  <ol class="round-steps">
    <li>${icon('cards',18)}<h3>${t('选卡锁仓','Stake once')}<span>${t('24 小时','24 hours')}</span></h3>
      <p>${t('每轮限一次，选 <b>1–3 张卡</b>。按卡面总额准备 A9，另备 GRAM 付网络费。','Choose <b>1–3 cards</b> once per round. Match their total with your own A9. Keep GRAM for network fees.')}</p></li>
    <li>${icon('target',18)}<h3>${t('冲价','Reach the target')}<span>${t('12 小时','12 hours')}</span></h3>
      <p>${t('每小时算一段。12 段中<b>至少 8 段</b>的时间加权均价达到目标价才通关。冲价结束后结算。','To pass, the time-weighted average price must reach the target in <b>at least 8 of 12</b> hourly periods. Settlement follows.')}</p></li>
    <li>${icon('wallet',18)}<h3>${t('通关后申请领取','Claim after a pass')}</h3>
      <p>${t('结算后可申请领回<b>全部本金 + 个人奖金的 20%</b>。其余奖金从结算起分 <b>14 天</b>逐秒解锁。实际到账请查钱包。','After settlement, you can claim <b>all your principal plus 20% of your reward</b>. The rest unlocks every second over <b>14 days</b>. Check your wallet for receipt.')}</p></li>
  </ol>`;
}
