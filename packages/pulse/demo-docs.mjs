// Only the offline exporter imports this overlay. Keep the public reader and its sources intact.
import {pair} from './reader.mjs';

const scope=pair('v17.4 C 本地演示 · 仅供模拟，尚未上线。','v17.4 C local demo · Simulation only. These rules are not live.');
const schedule=pair(
  '计划共 2,435 个名额。仍有本金锁仓的轮次正常结算时，无论通关与否，都占一个名额。空轮和中止不占名额，预留的基础预算和滚存原路退回，不新增销毁。',
  'The schedule has 2,435 slots. Each round that settles normally with a positive stake uses one slot, pass or fail. Empty and aborted rounds use no slot and return the reserved base budget and carryover without further burns.');
const closure=pair(
  '名额用完后只分滚存。无论通关与否，只有结算后用户池未划拨余额和用户滚存同时归零，才进入终局。终局后旧票仍可按原规则领取。',
  'Once all slots are used, only carryover funds further rounds. Pass or fail, the protocol ends only when both the unallocated user balance and user carryover are zero after settlement. Earlier tickets remain claimable under their original rules.');

const common=[
  ['应用仅提供常规领取。','仅支持常规领取，未解锁奖金不能折价急提。锁仓期内仍可提前解押。'],
  ['The app supports standard claims only.','Only standard claims are available. Locked rewards cannot be withdrawn early at a discount. You can still exit during the staking window.'],
  [pair('有锁仓且未通关时，本轮用户奖金预算销毁一半，余下滚存。常规轮全额销毁本轮团队基础额度，另销毁历史团队结转的一半。两处折半销毁均按 A9 最小单位向上取整。',
    'When a round with active locks fails, half the user reward budget for that round burns and the rest rolls over. In a regular round, the entire team base allocation for that round burns, along with half the previous team carryover. Each half burned is rounded up to the smallest A9 unit.'),
   pair('有锁仓且未通关时，本轮用户奖金预算销毁一半，余下滚存。本轮团队基础额度全部销毁。历史团队结转通常销毁一半，若本轮进入终局则全部销毁。折半销毁按 A9 最小单位向上取整。',
    'If a round with active stakes fails, half the user reward budget burns and the rest rolls over. The entire team base allocation burns, along with half the previous team carryover. If this failure ends the protocol, all team carryover burns. Each half burned rounds up to the smallest A9 unit.')],
  [pair('若未通关后剩余用户奖池低于最低开轮额度，且用户滚存为零，本轮即为最终轮，剩余团队池与全部团队结转一并销毁。空轮结算或轮次中止时，用户基础预算与滚存分别退回原池，不新增销毁。',
    'If the remaining user pool falls below the minimum round budget and no user carryover remains after a miss, this is the final round. The remaining team pool and all team carryover burn. Empty rounds and aborted rounds restore the user base budget and carryover to their respective pools without any additional burn.'),
   schedule+'</p><p>'+closure]
];

const paper=[
  [pair('从插卡锁仓到结算，读懂通关条件、奖金分配和本金风险。','Explore the rules, how rewards unlock and what you could lose.'),scope],
  ['按设计，国库一次性向轮次合约拨入 8,200,000,000 A9。首轮用户奖池基础预算为 700,000,000 A9，团队池基础预算为 120,000,000 A9；后续按各自剩余池计算，并考虑滚存与实际发放比例。',''],
  [" Under the design, the treasury funds the round contract once with 8,200,000,000 A9. The first round's base budgets are 700,000,000 A9 for rewards and 120,000,000 A9 for the team; later budgets use the respective remaining pools, carry-over and actual distribution.</span>",
   '</span></p><p>'+pair(
    '国库可在首轮前和计划期内两轮之间分批注资。用户池和团队池共用 2,435 个名额，各自用未划拨余额除以剩余名额，按 A9 最小单位向下取整，得到本轮基础额度。用户基础额度加上滚存，就是本轮用户奖金预算。',
    'The treasury can fund the pools in batches before the first round and between rounds while slots remain. Both pools share 2,435 slots. Each divides its unallocated balance by the remaining slots and rounds down to the smallest A9 unit. The user base allocation plus carryover forms the round reward budget.')+
   '</p><p>'+pair('若两池均已足额注资，首轮用户基础额度为 2,874,743.326488706 A9，团队基础额度为 492,813.141683778 A9。个人奖金按锁仓占比向下取整，可能为零。',
    'With both pools fully funded, the first base allocations are 2,874,743.326488706 A9 for users and 492,813.141683778 A9 for the team. Each reward is proportional to the stake and may round down to zero.')],
  [pair('需另附网络费。锁仓 0.30 GRAM，常规领取或退本 0.22 GRAM，提前解押 0.34 GRAM。扣除费用和必要留存后退回可退余量。',
    'Attach GRAM separately. Lock 0.30 GRAM, claim or refund 0.22 GRAM, early exit 0.34 GRAM. Refundable excess returns after fees and required reserves.'),
   pair('锁仓另附 0.30 GRAM。常规领取或退本的附款下限为 0.22 GRAM，提前解押为 0.34 GRAM。有存储欠费时，两项下限都可能提高。核对实付时，请从附款中扣除退回款，钱包发起费另计。',
    'Attach 0.30 GRAM to stake. The minimum attachment is 0.22 GRAM for a standard claim or refund and 0.34 GRAM for early exit. Outstanding storage fees can raise either minimum. Subtract returned funds from the attachment to calculate net cost. Wallet sending fees apply separately.')]
];

const terms=[
  [pair('适用于 A9 官网、小程序和 Telegram 官方入口。','Applies to the A9 website, Mini App, and official Telegram entry.'),scope]
];

export function demoDocument(name,html){
  if(name==='privacy.html')return html;
  if(name!=='greenpaper'&&name!=='terms.html')throw Error('Unknown demo document '+name);
  for(const [source,copy] of [...common,...(name==='greenpaper'?paper:terms)]){
    const index=html.indexOf(source);
    if(index<0||index!==html.lastIndexOf(source))throw Error('Review demo '+name+' wording near '+source.slice(0,60));
    html=html.replace(source,()=>copy);
  }
  return html;
}
