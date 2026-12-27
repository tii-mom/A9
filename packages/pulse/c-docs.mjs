// Publishable v17.4 C rule disclosures for mainnet read-only builds.
// Keeps testnet v17.3 compatibility, demo-docs local simulation overlays, and v174-docs offline review copies untouched.
import { pair } from './reader.mjs';

const SCHEDULE = pair(
  '计划共 2,435 个基础预算名额（2,435 个名额并非实际总轮数上限）。仍有本金锁仓的轮次正常结算时，无论通关与否，都占一个名额。空轮和中止不占名额，预留的基础预算和滚存原路退回，不新增销毁。',
  'The schedule has 2,435 base budget slots (2,435 slots are not a fixed cap on total rounds). Each round that settles normally with a positive stake uses one slot, pass or fail. Empty and aborted rounds use no slot and return the reserved base budget and carryover without further burns.',
);

const CLOSURE = pair(
  '名额用完后只分滚存；叠加空轮、中止与纯滚存轮后，实际结算轮数可能超过 2,435 轮。无论通关与否，只有结算后用户池未划拨余额和用户滚存同时归零，才进入终局。终局后旧票仍可按原规则领取。',
  'Once all slots are used, only carryover funds further rounds, so actual settled rounds may exceed 2,435 after empty, aborted, and carryover-only rounds. Pass or fail, the protocol ends only when both the unallocated user balance and user carryover are zero after settlement. Earlier tickets remain claimable under their original rules.',
);

const POOL_FORMULA = pair(
  '协议上限预留用户池 7,000,000,000 A9、团队池 1,200,000,000 A9。国库可在首轮前和计划期内两轮之间分批注资，实际放入多少、还剩多少，请查看合约记录。用户池和团队池共用 2,435 个名额，各自按未划拨余额除以剩余名额、按 A9 最小单位向下取整，得到本轮基础额度；用户基础额度加上滚存，就是本轮用户奖金预算。',
  'Protocol pool caps reserve up to 7,000,000,000 A9 for the user pool and 1,200,000,000 A9 for the team pool. The treasury may fund the pools in batches before the first round and between rounds while slots remain; verify actual funded balances on-chain. Both pools share 2,435 slots. Each divides its unallocated balance by the remaining slots and rounds down to the smallest A9 unit to derive the round base allocation; user base allocation plus carryover forms the round reward budget.',
);

const TEAM_PASS_RELEASE = pair(
  '通关时，团队不按基础额度固定到账，而是按当轮用户可分配额占当轮用户奖金预算的比例计提团队份额：floor((本轮团队基础额度 + 既有团队结转) × 本轮用户可分配额 ÷ 本轮用户奖金预算)，按 A9 最小单位向下取整；未释放的团队余额自动结转至后续轮次。合约计提额不代表团队钱包已实际到账，实收须单独核对收款钱包记录。',
  'When a round passes, the team does not receive its base allocation automatically. Instead, the contract accrues a proportional team share rounded down to the smallest A9 unit: floor((round team base allocation + prior team carryover) × round user distributable amount ÷ round user reward budget). Any unreleased team balance carries forward to later rounds. Accrued contract shares are not proof of wallet receipt; verify actual transfers on the recipient wallet separately.',
);

const FULL_POOL_EXAMPLE = pair(
  '仅作为满池示例：若用户池 7,000,000,000 A9 与团队池 1,200,000,000 A9 均已足额注资，按 2,435 个名额向下取整，首轮用户基础额度为 2,874,743.326488706 A9，团队基础额度为 492,813.141683778 A9。该示例不代表注资已批准或已发生，也不构成收益承诺；实际个人奖金按锁仓占比向下取整，可能为零。',
  'Illustrative full-pool example only: if the 7,000,000,000 A9 user pool and 1,200,000,000 A9 team pool are both fully funded, dividing by 2,435 slots and rounding down yields first-round base allocations of 2,874,743.326488706 A9 for users and 492,813.141683778 A9 for the team. This example does not imply funding is approved or completed, nor does it promise any return. Each reward is proportional to the stake, rounded down, and may be zero.',
);

const LOW_PARTICIPATION_EXAMPLE = pair(
  '低参与示例：沿用上述满池首轮参数且无历史结转，若全轮总锁仓仅 100 A9 并通关，当轮用户可分配额受 5 倍上限约束为 500 A9；团队当轮按比例计提 85.714285714 A9，其余 492,727.427398064 A9 结转至后续轮次。',
  'Low-participation example: using the same full-pool first round with zero carryover, if total staking is 100 A9 and the round passes, the 5x cap limits round user distributable rewards to 500 A9; the contract accrues 85.714285714 A9 for the team and carries 492,727.427398064 A9 forward to later rounds.',
);

const NETWORK_FEES = pair(
  '锁仓另附 0.30 GRAM。常规领取或退本的附款下限为 0.22 GRAM，提前解押为 0.34 GRAM。有存储欠费时，两项下限都可能提高。核对实付时，请从附款中扣除退回款，钱包发起费另计。',
  'Attach 0.30 GRAM to stake. The minimum attachment is 0.22 GRAM for a standard claim or refund and 0.34 GRAM for early exit. Outstanding storage fees can raise either minimum. Subtract returned funds from the attachment to calculate net cost. Wallet sending fees apply separately.',
);

// Both editions use the reviewed bilingual clauses. Keep their passive markup checks.
export function illustratedDisclosures() {
  const html = [SCHEDULE, CLOSURE, POOL_FORMULA, TEAM_PASS_RELEASE, FULL_POOL_EXAMPLE,
    LOW_PARTICIPATION_EXAMPLE, NETWORK_FEES, pair(
      '未解锁奖金不能折价急提。锁仓期内仍可提前解押。未通关时，团队历史结转通常销毁一半，若本轮进入终局则全部销毁。',
      'Locked rewards cannot be withdrawn early at a discount. You can still exit during the staking window. On a miss, half of prior team carryover burns unless the protocol ends, when all team carryover burns.',
    )].map(text => '<p>' + text + '</p>').join('');
  assertCleanMainnetOutput('greenpaper', html);
  return html;
}

const COMMON_REPLACES = [
  ['应用仅提供常规领取。', '仅支持常规领取，未解锁奖金不能折价急提。锁仓期内仍可提前解押。'],
  [
    'The app supports standard claims only.',
    'Only standard claims are available. Locked rewards cannot be withdrawn early at a discount. You can still exit during the staking window.',
  ],
  [
    pair(
      '有锁仓且未通关时，本轮用户奖金预算销毁一半，余下滚存。常规轮全额销毁本轮团队基础额度，另销毁历史团队结转的一半。两处折半销毁均按 A9 最小单位向上取整。',
      'When a round with active locks fails, half the user reward budget for that round burns and the rest rolls over. In a regular round, the entire team base allocation for that round burns, along with half the previous team carryover. Each half burned is rounded up to the smallest A9 unit.',
    ),
    pair(
      '有锁仓且未通关时，本轮用户奖金预算销毁一半，余下滚存。本轮团队基础额度全部销毁。历史团队结转通常销毁一半，若本轮进入终局则全部销毁。折半销毁按 A9 最小单位向上取整。',
      'If a round with active stakes fails, half the user reward budget burns and the rest rolls over. The entire team base allocation burns, along with half the previous team carryover. If this failure ends the protocol, all team carryover burns. Each half burned rounds up to the smallest A9 unit.',
    ),
  ],
  [
    pair(
      '若未通关后剩余用户奖池低于最低开轮额度，且用户滚存为零，本轮即为最终轮，剩余团队池与全部团队结转一并销毁。空轮结算或轮次中止时，用户基础预算与滚存分别退回原池，不新增销毁。',
      'If the remaining user pool falls below the minimum round budget and no user carryover remains after a miss, this is the final round. The remaining team pool and all team carryover burn. Empty rounds and aborted rounds restore the user base budget and carryover to their respective pools without any additional burn.',
    ),
    SCHEDULE + '</p><p>' + CLOSURE,
  ],
];

const GREENPAPER_REPLACES = [
  [
    '按设计，国库一次性向轮次合约拨入 8,200,000,000 A9。首轮用户奖池基础预算为 700,000,000 A9，团队池基础预算为 120,000,000 A9；后续按各自剩余池计算，并考虑滚存与实际发放比例。',
    '',
  ],
  [
    " Under the design, the treasury funds the round contract once with 8,200,000,000 A9. The first round's base budgets are 700,000,000 A9 for rewards and 120,000,000 A9 for the team; later budgets use the respective remaining pools, carry-over and actual distribution.</span>",
    '</span></p><p>' + POOL_FORMULA + '</p><p>' + TEAM_PASS_RELEASE + '</p><p>' + FULL_POOL_EXAMPLE + '</p><p>' + LOW_PARTICIPATION_EXAMPLE,
  ],
  [
    pair(
      '需另附网络费。锁仓 0.30 GRAM，常规领取或退本 0.22 GRAM，提前解押 0.34 GRAM。扣除费用和必要留存后退回可退余量。',
      'Attach GRAM separately. Lock 0.30 GRAM, claim or refund 0.22 GRAM, early exit 0.34 GRAM. Refundable excess returns after fees and required reserves.',
    ),
    NETWORK_FEES,
  ],
];

const TERMS_REPLACES = [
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

function assertCleanMainnetOutput(name, html) {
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
      '实际结算轮数可能超过 2,435',
      'actual settled rounds may exceed 2,435',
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
      `<p>${POOL_FORMULA}</p><p>${TEAM_PASS_RELEASE}</p><p>${FULL_POOL_EXAMPLE}</p><p>${LOW_PARTICIPATION_EXAMPLE}</p>`,
    );
    out = appendToClause(out, pair('转账与退款', 'Transfers and refunds'), `<p>${NETWORK_FEES}</p>`);
  }
  assertCleanMainnetOutput(name, out);
  return out;
}
