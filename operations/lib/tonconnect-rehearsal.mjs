// Synthetic public cells and in-memory TonCenter-shaped responses only.
// No key material, RPC client, wallet session or signing library is needed.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const { Address, beginCell, external, storeMessage } =
  createRequire(new URL('../../.github/ci-tools/package.json', import.meta.url))('@ton/ton');
const hash = text => createHash('sha256').update(text).digest('base64');
const b64 = hex => Buffer.from(hex, 'hex').toString('base64');

export function simulate(plan) {
  const rows = [];
  let stage = 0;
  function facts() {
    const { treasury, deployer, keeper, roundOpener, teamWallet } = plan.roles;
    const a = plan.addresses;
    const e = plan.parameters.economics;
    const wallet = plan.code.JettonWallet.codeHash;
    const absent = { state: 'uninitialized' };
    const jetton = (ownerAddress, balanceRaw) => ({
      state: 'active', ownerAddress, minterAddress: a.jettonMaster.raw, balanceRaw,
      codeCellHash: wallet, jettonWalletCodeHash: wallet,
    });
    const sent = (address, balanceNano) => {
      const seqno = plan.steps.slice(0, stage).filter(s => s.from === address).length;
      return { address, seqno, state: seqno ? 'active' : 'uninitialized', balanceNano };
    };
    return {
      globalId: -239,
      senders: { deployer: sent(deployer, '2200000000'), treasury: sent(treasury, '1100000000') },
      master: stage < 1 ? absent : {
        state: 'active', codeCellHash: plan.code.JettonMaster.codeHash, jettonWalletCodeHash: wallet,
        totalSupplyRaw: stage >= 2 ? e.totalSupplyRaw : '0', mintable: stage === 1,
        adminAddress: stage >= 3 ? null : treasury, adminRenounced: stage >= 3,
        metadataCellHash: plan.steps[0].expected.jettonMaster.metadataCellHash,
      },
      treasuryWallet: stage < 2 ? absent : jetton(treasury, stage === 5 ? '1800000000000000000' : e.totalSupplyRaw),
      controllerWallet: stage < 5 ? absent : jetton(a.roundController.raw, e.totalPoolRaw),
      controller: stage < 4 ? absent : {
        state: 'active', codeCellHash: plan.code.RoundController.codeHash,
        governance: { keeper, roundOpener, teamWallet, treasury },
        jettonWalletAddress: a.controllerJettonWallet.raw, pendingRoleUpdate: null,
        schedule: { scheduledRounds: 2435, scheduledSettled: 0, roundActive: false },
        protocolState: { currentRoundId: '0', successCount: '0', carryRaw: '0', teamCarryRaw: '0',
          poolRemainingRaw: stage === 5 ? e.rewardPoolRaw : '0', teamPoolRemainingRaw: stage === 5 ? e.teamPoolRaw : '0' },
      },
    };
  }
  function wallet(step) {
    if (step !== stage + 1) throw Error('SIMULATION_ORDER');
    const s = plan.steps[step - 1];
    const body = beginCell().storeStringTail('A9 local rehearsal ' + step).endCell();
    const msg = external({ to: Address.parse(s.from), body });
    const cell = beginCell().store(storeMessage(msg)).endCell();
    let incoming = { hash: cell.hash().toString('base64'), source: null, destination: s.from };
    const add = (destination, value, payload, bounce = true, init = null) => {
      const account = incoming.destination;
      const out = { hash: hash('out' + rows.length), source: account, destination, value, bounce, bounced: false,
        message_content: { hash: payload }, init_state: init ? { hash: b64(init.cellHash) } : null };
      rows.push({ account, now: Math.floor(Date.now() / 1000), hash: hash('tx' + rows.length), end_status: 'active',
        in_msg: incoming, out_msgs: destination ? [out] : [],
        description: { type: 'ord', aborted: false, compute_ph: { success: true, exit_code: 0 },
          action: { valid: true, success: true, result_code: 0 } } });
      incoming = out;
    };
    add(s.to.raw, s.attachNano, b64(s.body.cellHash), s.bounce, s.stateInit);
    if (step === 2) add(plan.addresses.treasuryJettonWallet.raw, s.forwardNano, hash('mint'));
    if (step === 5) {
      add(plan.addresses.controllerJettonWallet.raw, '398800065', hash('transfer'));
      add(plan.addresses.roundController.raw, s.forwardNano, hash('notify'), false);
    }
    add(null);
    stage++;
    return cell.toBoc().toString('base64');
  }
  return { rows, wallet, facts, chain: {
    chainTime: async () => ({ nowSec: Math.floor(Date.now() / 1000) }),
    transactionsV3: async ({ account }) => rows.filter(tx => tx.account === account),
  } };
}
