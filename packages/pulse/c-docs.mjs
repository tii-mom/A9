// Publishable v17.4 C rule disclosures for mainnet read-only builds.
// Keeps testnet v17.3 compatibility, demo-docs local simulation overlays, and v174-docs offline review copies untouched.
import { pair } from './reader.mjs';

// The terms page switches languages in place. Each illustrated edition
// ships just its own language, using these same reviewed amounts and rules.
const SCHEDULE = [
  '基础预算共 2,435 份。只要还有人锁着 A9，正常结算就用一份，过不过关都算。无人锁仓或中止不占份数。这两种情况下，预留的预算和以前留下的钱各回原处，不再销毁。',
  'There are 2,435 base budgets. Each normal settlement with A9 still locked uses one, pass or fail. Empty or stopped rounds use none. Both the reserved budget and prior savings go back where they came from. Nothing extra burns.',
];

const CLOSURE = [
  '份数用完后，只能分以前留下的奖励，所以实际结算轮数可能超过 2,435 轮。过不过关都一样，结算后，用户奖励中还没安排到各轮的钱和历轮留下的钱都为零，才结束。旧凭证仍可按原规则领取。',
  'After that, rounds use only saved rewards, so actual settled rounds may exceed 2,435. Pass or fail, the program ends only when both unused user funds and savings from earlier rounds are zero after settlement. Earlier tickets remain claimable under their original rules.',
];

const POOL_FORMULA = [
  '用户奖励上限 7,000,000,000 A9，团队上限 1,200,000,000 A9。国库可在首轮前或还有份数时的两轮之间分批存入。存了多少、还剩多少，可查合约记录。双方共用这 2,435 份。各自用还没安排到各轮的余额 ÷ 剩余份数，舍去不足 0.000000001 A9 的零头，得到本轮基础金额。用户本轮基础金额加上以前留下的奖励，就是本轮奖金预算。',
  'The limits are 7,000,000,000 A9 for users and 1,200,000,000 A9 for the team. The treasury can add funds in batches before the first round or between rounds while budgets remain. Check deposits and balances in the contract. Both sides share the 2,435 budgets. For each side, divide funds not yet assigned to rounds by the remaining count. Round down to 0.000000001 A9. Add saved user rewards to the user base to get this round’s bonus budget.',
];

const TEAM_PASS_RELEASE = [
  '过关时，大家能分到奖金预算的几成，团队也按这个比例算。团队份额 =（本轮团队基础金额 + 团队以前留下的钱）× 大家能分的奖金 ÷ 本轮奖金预算。舍去不足 0.000000001 A9 的零头，没分的留给以后。算出份额不代表已经到账，要另查团队钱包。',
  'On a pass, the team gets the same fraction of its budget as users do of theirs. Team share = (team base + prior team savings) × bonus available to users ÷ bonus budget. Round down to 0.000000001 A9. Save the rest for later rounds. Check the team wallet separately to confirm receipt.',
];

const FULL_POOL_EXAMPLE = [
  '假设两边都存到上限，各除以 2,435 并舍去零头。首轮用户基础金额为 2,874,743.326488706 A9，团队为 492,813.141683778 A9。仅为算例，不代表资金已获批或已存入，也不保证收益。个人按本金占比分，舍去零头后可能为零。',
  'Example only. If both sides are fully funded, divide each by 2,435 and round down. The first base amounts are 2,874,743.326488706 A9 for users and 492,813.141683778 A9 for the team. This does not imply funding is approved or completed, nor does it promise any return. Your share depends on your stake and may round down to zero.',
];

const LOW_PARTICIPATION_EXAMPLE = [
  '沿用上例，首轮没有以前留下的钱。若大家只锁了 100 A9 并过关，按 5 倍上限共分 500 A9。团队按比例算出 85.714285714 A9，余下 492,727.427398064 A9 留给以后。',
  'In that first round, with no prior savings, suppose users lock just 100 A9 and pass. The 5× cap limits the total bonus to 500 A9. The team share is 85.714285714 A9, leaving 492,727.427398064 A9 for later rounds.',
];

const NETWORK_FEES = [
  '锁仓另附 0.30 GRAM。领取或退本至少附 0.22 GRAM，提前退出至少附 0.34 GRAM。欠存储费时，这两项最低金额都可能提高。实付要减去退回款，再加钱包发起费。',
  'Attach 0.30 GRAM to lock A9, at least 0.22 GRAM to claim or get a refund and at least 0.34 GRAM to exit early. Unpaid storage fees can raise either minimum. Subtract returned funds and add wallet sending fees.',
];

const CLAIM_LIMITS = [
  '只能正常领取。未解锁的奖金即使少拿一些也不能提前领。锁仓期内仍可提前退出。',
  'Only standard claims are available. You cannot take locked rewards early, even for a smaller amount. You can still exit during the staking window.',
];

const MISSED_ROUND = [
  '有人锁仓但没过关，用户奖金预算销毁一半，其余留给下轮。团队本轮基础金额全部销毁。团队以前留下的钱通常销毁一半，若这次结算后整个计划结束，则全部销毁。折半销毁时，按 0.000000001 A9 向上取整。',
  'On a miss with active stakes, half the user budget burns. Save the rest for the next round. The full team base burns, plus half of prior team savings. If this settlement ends the program, all prior team savings burn. Round each half burned up to 0.000000001 A9.',
];

const budgetRules = [POOL_FORMULA, TEAM_PASS_RELEASE, FULL_POOL_EXAMPLE, LOW_PARTICIPATION_EXAMPLE];
const bilingual = clauses => clauses.map(text => pair(...text)).join('</p><p>');

export function illustratedDisclosures(en) {
  const fees = NETWORK_FEES[en ? 1 : 0];
  const rules = [SCHEDULE, CLOSURE, ...budgetRules, CLAIM_LIMITS, MISSED_ROUND]
    .map(text => '<p>' + text[en ? 1 : 0] + '</p>').join('');
  assertCleanMainnetOutput('greenpaper', rules + fees, en ? 'en' : 'zh');
  return { fees, rules };
}

const COMMON_REPLACES = [
  ['应用仅提供常规领取。', CLAIM_LIMITS[0]],
  [
    'The app supports standard claims only.',
    CLAIM_LIMITS[1],
  ],
  [
    pair(
      '有锁仓且未通关时，本轮用户奖金预算销毁一半，余下滚存。常规轮全额销毁本轮团队基础额度，另销毁历史团队结转的一半。两处折半销毁均按 A9 最小单位向上取整。',
      'When a round with active locks fails, half the user reward budget for that round burns and the rest rolls over. In a regular round, the entire team base allocation for that round burns, along with half the previous team carryover. Each half burned is rounded up to the smallest A9 unit.',
    ),
    pair(...MISSED_ROUND),
  ],
  [
    pair(
      '若未通关后剩余用户奖池低于最低开轮额度，且用户滚存为零，本轮即为最终轮，剩余团队池与全部团队结转一并销毁。空轮结算或轮次中止时，用户基础预算与滚存分别退回原池，不新增销毁。',
      'If the remaining user pool falls below the minimum round budget and no user carryover remains after a miss, this is the final round. The remaining team pool and all team carryover burn. Empty rounds and aborted rounds restore the user base budget and carryover to their respective pools without any additional burn.',
    ),
    bilingual([SCHEDULE, CLOSURE]),
  ],
];

const GREENPAPER_REPLACES = [
  [
    '按设计，国库一次性向轮次合约拨入 8,200,000,000 A9。首轮用户奖池基础预算为 700,000,000 A9，团队池基础预算为 120,000,000 A9；后续按各自剩余池计算，并考虑滚存与实际发放比例。',
    '',
  ],
  [
    " Under the design, the treasury funds the round contract once with 8,200,000,000 A9. The first round's base budgets are 700,000,000 A9 for rewards and 120,000,000 A9 for the team; later budgets use the respective remaining pools, carry-over and actual distribution.</span>",
    '</span></p><p>' + bilingual(budgetRules),
  ],
  [
    pair(
      '需另附网络费。锁仓 0.30 GRAM，常规领取或退本 0.22 GRAM，提前解押 0.34 GRAM。扣除费用和必要留存后退回可退余量。',
      'Attach GRAM separately. Lock 0.30 GRAM, claim or refund 0.22 GRAM, early exit 0.34 GRAM. Refundable excess returns after fees and required reserves.',
    ),
    pair(...NETWORK_FEES),
  ],
];

const TERMS_REPLACES = [
  [pair('销毁与滚存', 'Burns and carryover'), pair('销毁和留给下轮的钱', 'What burns and what stays')],
  [
    '未通关时，前 <span class="unit">6 小时</span>锁仓损失本金的 <span class="unit">5%</span>，之后锁仓损失 <span class="unit">10%</span>。',
    '未通关时，按每笔本金在开轮后的入账时间分档：不足 <span class="unit">6 小时</span>入账的部分损失本金的 <span class="unit">5%</span>，刚好满 <span class="unit">6 小时</span>及之后入账的部分损失 <span class="unit">10%</span>。同一凭证跨两段入账的，按各段金额分别计算。',
  ],
  [
    'If the round fails, you lose <span class="unit">5%</span> of principal for locks in the first <span class="unit">6 hours</span> or <span class="unit">10%</span> for later locks.',
    'If the round fails, each deposit is tiered by when it was credited after the round opened: a deposit credited less than <span class="unit">6 hours</span> after opening loses <span class="unit">5%</span> of principal, and a deposit credited at hour <span class="unit">6</span> or later (including exactly at hour 6) loses <span class="unit">10%</span>. If one ticket has deposits in both tiers, each portion is calculated separately.',
  ],
  [
    'Failed · Credited in the first <span class="unit">6 hours</span>',
    'Failed · Credited before <span class="unit">hour 6</span>',
  ],
  [
    'Failed · Credited <span class="unit">6 hours</span> or more after opening',
    'Failed · Credited at <span class="unit">hour 6</span> or later',
  ],
];

function replaceOnce(html, before, after, context) {
  const index = html.indexOf(before);
  if (index < 0 || index !== html.lastIndexOf(before)) {
    throw new Error(`Review mainnet C ${context} wording near ${before.slice(0, 60)}`);
  }
  return html.replace(before, () => after);
}

function appendToClause(html, heading, extraHtml) {
  const start = html.indexOf(heading);
  const end = start >= 0 ? html.indexOf('</div>', start) : -1;
  if (start < 0 || end < 0) throw new Error(`Review mainnet C terms clause ${heading.slice(0, 40)}`);
  return html.slice(0, end) + extraHtml + html.slice(end);
}

function assertCleanMainnetOutput(name, html, language) {
  if (/700,000,000|120,000,000|700000000|120000000|最低开轮额度|minimum round budget|一次性向轮次合约|funds the round contract once|本地演示|local demo|待验收|pending review|拟定规则|proposed rules|C 版待验收|C · Pending/i.test(html)) {
    throw new Error(`Forbidden legacy or review text in mainnet C ${name}`);
  }
  if (/<(?:script|button|input|iframe|form|object|embed)\b|\bon\w+\s*=/i.test(html)) {
    throw new Error(`Unexpected active markup in mainnet C ${name}`);
  }
  if (name === 'greenpaper' || name === 'terms.html') {
    for (const required of [
      '2,435',
      '2,874,743.326488706 A9',
      '492,813.141683778 A9',
      '85.714285714 A9',
      '492,727.427398064 A9',
      ...(language === 'en' ? [] : ['实际结算轮数可能超过 2,435']),
      ...(language === 'zh' ? [] : ['actual settled rounds may exceed 2,435']),
      '0.30 GRAM',
      '0.22 GRAM',
      '0.34 GRAM',
    ]) {
      if (!html.includes(required)) throw new Error(`Missing mainnet C ${name} disclosure: ${required}`);
    }
  }
}

export function mainnetDocument(name, html) {
  if (name === 'privacy.html') {
    assertCleanMainnetOutput(name, html);
    return html;
  }
  if (name !== 'greenpaper' && name !== 'terms.html') {
    throw new Error('Unknown mainnet C document ' + name);
  }
  let out = html.replaceAll('\r\n', '\n');
  for (const [before, after] of COMMON_REPLACES) {
    out = replaceOnce(out, before, after, name);
  }
  if (name === 'greenpaper') {
    for (const [before, after] of GREENPAPER_REPLACES) {
      out = replaceOnce(out, before, after, name);
    }
  } else {
    for (const [before, after] of TERMS_REPLACES) {
      out = replaceOnce(out, before, after, name);
    }
    out = appendToClause(
      out,
      pair('奖金与领取', 'Rewards and claims'),
      `<p>${bilingual(budgetRules)}</p>`,
    );
    out = appendToClause(out, pair('转账与退款', 'Transfers and refunds'), `<p>${pair(...NETWORK_FEES)}</p>`);
  }
  assertCleanMainnetOutput(name, out);
  return out;
}
