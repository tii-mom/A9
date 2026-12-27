import { a9Line } from '../js/money.js';
import { cardFace } from '../js/primitives.js';
import { element, billRow as line } from './workbench.js';
import { reference } from './verification.js';
import { failureNotice } from './notices.js';
import { V175_CODE } from '../../../backend/src/v175/constants.mjs';
import { pinnedTicketAddress, pinnedWalletAddress } from '../../../backend/src/v175/address.mjs';
import { parseTonAddress, normalizeTonAddress } from '../../../backend/src/ton-address.mjs';
import { buildV15StakeTx, buildV17EarlyExitTx, buildV175ClaimTx } from '../../../backend/src/vendor/v15-tx.js';

const now = () => Math.floor(Date.now() / 1000);
const uint = value => typeof value === 'string' && /^(0|[1-9]\d{0,36})$/.test(value);
const amount = value => uint(value) ? a9Line(value) : ['—'];
const fresh = (at, ttl) => Number.isSafeInteger(at) && at <= Date.now() + 5000 && Date.now() - at < ttl;
const settled = new Set(['SUCCEEDED','FAILED_PERMANENT','TECHNICAL_ABORTED']);
const stakePath = '/api/cards/stake-intent';
const orderId = /^qsi_[a-f0-9]{12}$/;
const cardId = /^qc_[a-f0-9]{12}$/;
const address = value => {
  const parsed = parseTonAddress(value);
  return parsed?.workchain === 0 && !parsed.testOnly && parsed.hash.some(Boolean) ? normalizeTonAddress(value) : null;
};

function requireState(ok, code = 'SIGNING_STATE_UNAVAILABLE') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

const note = text => element('p', 'muted', text);

function windowOpen(round) {
  return round?.state === 'STAKING_OPEN' && Number.isSafeInteger(round.stakeOpenAt) &&
    Number.isSafeInteger(round.stakeCloseAt) && round.stakeOpenAt > 0 &&
    round.stakeOpenAt <= now() && round.stakeCloseAt > now() + 30 && round.stakeCloseAt <= 0xffffffff;
}

function exitQuote(ticket) {
  if (!uint(ticket.amountRaw) || !BigInt(ticket.amountRaw)) return false;
  const principal = BigInt(ticket.amountRaw);
  const refund = principal * 85n / 100n;
  return ticket.canEarlyExit === true && ticket.roundState === 'STAKING_OPEN' && ticket.principalDone === false &&
    ticket.earlyExitRefundRaw === String(refund) && ticket.earlyExitBurnRaw === String(principal - refund);
}

function claimQuote(ticket) {
  return ticket.canClaim === true && settled.has(ticket.roundState) &&
    [ticket.claimablePrincipalRaw, ticket.claimableRewardRaw, ticket.claimableTotalRaw].every(uint) &&
    BigInt(ticket.claimableTotalRaw) > 0n && ticket.actionableClaimRaw === ticket.claimableTotalRaw &&
    BigInt(ticket.claimablePrincipalRaw) + BigInt(ticket.claimableRewardRaw) === BigInt(ticket.claimableTotalRaw);
}

// The wallet callback is only a cue to refresh. The server resolves the deposit
// from the original intent ID. No client-provided amount or wallet BOC is proof.
export async function renderRound({ host, t, client, config, rounds, wallet, canPay, present, onMine }) {
  const root = element('div','tx-list');
  host.replaceChildren(root);
  const active = () => root.isConnected && host.contains(root);
  const connected = () => requireState(active() && wallet && address(wallet) === wallet, 'WALLET_CHANGED');
  if (!wallet || address(wallet) !== wallet) {
    root.append(note(t('请先登录钱包查看冲关卡和锁仓票据。','Sign in to view your cards and stake tickets.')));
    return;
  }
  const id = config?.poolState?.currentRoundId;
  const rc = address(config?.contracts?.roundController);
  const master = address(config?.contracts?.jettonMaster);
  const current = Array.isArray(rounds) ? rounds.at(-1) : null;
  const userPath = '/api/user/' + encodeURIComponent(wallet);
  const cards = config?.questCards;
  const roundName = n => t('第 ' + n + ' 轮','Round ' + n);
  const attached = t('随交易附带，网络费另计','Attached, plus network fees');
  const retry = t('请核对原单，勿重复签名。','Check the original order. Do not sign again.');
  const viewOnly = t('当前仅可查看票据和核验原单。','You can view tickets and check existing orders here.');
  const validConfig = c => c?.network === 'mainnet' && c.protocolVersion === 'v17.5' && c.stakeProtocolVersion === 'v17.5' &&
    c.poolState?.dataAvailable === true && c.poolState.currentRoundId === id && Number.isInteger(id) && id > 0 &&
    c.contracts?.stakingEnabled === true && rc && master && address(c.contracts.roundController) === rc &&
    address(c.contracts.jettonMaster) === master && new Set([wallet, rc, master]).size === 3 &&
    Object.entries(V175_CODE).every(([key, hash]) => c.contractCodeHashes?.[key] === hash) &&
    c.isDemo !== true && c.mode !== 'demo' && fresh(c.syncedAt, 60000);
  const validRound = (r, n) => r?.roundId === n && r.protocolVersion === 'v17.5' && r.network === 'mainnet' &&
    address(r.controller) === rc && r.isDemo !== true && r.chainReadStale === false && !r.snapshotStale &&
    Number.isSafeInteger(r.pendingDeposits) && r.pendingDeposits >= 0 &&
    fresh(r.chainReadAt, settled.has(r.state) ? 60000 : 15000);
  const allowStake = c => c.questCards?.enabled === true && c.questCards.stakeEnabled === true &&
    c.questCards.maxSlotsPerRound === 3 && c.questCards.maxNewbieSlotsPerRound === 1;
  const validUser = u => u?.privateDataVisible === true && address(u.walletAddress) === wallet &&
    u.protocolVersion === 'v17.5' && u.ticketsAvailable === true && Array.isArray(u.tickets) &&
    u.ticketRange?.currentRoundId === id;
  const validWallet = u => u?.balanceAvailable === true && uint(u.a9BalanceRaw) && address(u.jettonWallet);
  const ticketQuery = (from,to) => userPath + '?fromRound=' + from + '&toRound=' + to;
  const canSign = validConfig(config);
  const canStake = canPay === true && canSign;
  const notice = note('');
  notice.setAttribute('role','status');

  function panel(title) {
    const block = element('section','panel tx-block');
    block.append(element('h3','',title));
    root.append(block);
    return block;
  }

  function feedback(error) {
    const proof = error?.proofStatus || error?.details?.proofStatus;
    if (proof === 'ACK_PENDING') return t('入金已受理，正在等票据确认。卡片仍锁定，请稍后核验。','Deposit accepted. Cards stay locked until the ticket confirms. Check again later.');
    if (proof === 'REJECTED') return t('入金被退回或未成功，卡片尚未核销。请保留原单等待处理。','Deposit returned or unsuccessful. Cards are unconsumed. Keep the order for review.');
    const shared = failureNotice(error, t);
    if (shared) return shared;
    if (error?.code === 'ONCHAIN_TX_PENDING') return t('暂未查到最终回执。','Waiting for final confirmation. ') + retry;
    if (error?.code === 'INSUFFICIENT_A9') return t('钱包中的 A9 不足，请减少选卡。','Insufficient A9. Select fewer cards.');
    if (error?.code === 'ROUND_ALREADY_PARTICIPATED') return t('本轮已有参与记录。','You already entered this round. ') + retry;
    if (error?.code === 'WALLET_CHANGED') return t('请重新登录原钱包。','Sign in with the original wallet.');
    return t('暂时无法确认结果，请稍后查看记录。','Result pending. Check your records shortly.');
  }

  function button(label, handle, primary = false) {
    const el = element('button', primary ? 'btn primary wide' : 'btn', label);
    el.type = 'button';
    el.addEventListener('click', async () => {
      if (el.disabled || !active() || !root.contains(el)) return;
      el.disabled = true;
      notice.textContent = '';
      try { await handle(); }
      catch (error) { notice.textContent = feedback(error); }
      finally { el.disabled = false; }
    });
    return el;
  }

  let revision = 0;
  async function refresh(to = id) {
    const seq = ++revision;
    const validId = Number.isInteger(to) && to > 0 && to <= 0xffffffff;
    const from = validId ? Math.max(1, to - 7) : 0;
    root.replaceChildren(notice, element('p','muted loading-sheen',t('正在核对卡片和票据…','Checking cards and tickets…')));
    // No historical range can be displayed before Round 1. Keep inventory
    // and pending-order recovery, including their explicit refresh controls.
    const unopened = id === 0 && to === 0 && config.poolState.dataAvailable === true &&
      config.network === 'mainnet' && config.protocolVersion === 'v17.5' &&
      !config.stale && !config.degraded && Array.isArray(rounds) && rounds.length === 0;
    const [mine, user] = await Promise.allSettled([
      client.get('/api/cards/mine'), unopened ? null : client.get(validId ? ticketQuery(from, to)+'&view=tickets' : userPath+'?view=tickets'),
    ]);
    if (!active() || seq !== revision) return;
    const data = mine.value, portfolio = user.value;
    onMine?.(data);
    root.replaceChildren(notice);
    const heading = element('div','between');
    heading.append(element('h3','',t('我的锁仓','My stakes')), button(t('刷新状态','Refresh'), () => refresh(to)));
    root.append(heading);
    if (!canSign) root.append(note(viewOnly));
    const orders = Array.isArray(data?.pendingStakeIntents) ? data.pendingStakeIntents : null;
    if (!orders || !Array.isArray(data.cards)) root.append(note(t('卡片和原单暂不可用，请稍后刷新。','Cards and orders are unavailable. Refresh later.')));
    for (const order of orders || []) if (orderId.test(order?.intentId) && order.walletKey === wallet) recovery(order);
    if (!validId || !validUser(portfolio) || portfolio.ticketRange.fromRound !== from || portfolio.ticketRange.toRound !== to) {
      // No ticket range exists before Round 1. Preserve recovery and any read errors.
      if (id === 0 && orders?.length === 0 && Array.isArray(data.cards)) root.replaceChildren();
      else root.append(note(t('票据状态暂不可用。请稍后刷新。','Tickets are unavailable. Refresh later.')));
      return;
    }
    const tickets = portfolio.tickets;
    const busy = orders?.some(o => o?.roundId === id) || tickets.some(ticket => ticket?.roundId === id);
    if (to === id && !busy && orders && Array.isArray(data.cards)) {
      if (canStake && allowStake(config) && validRound(current,id) && windowOpen(current) && validWallet(portfolio)) {
        picker(data.cards, portfolio);
      } else if (canSign) {
        root.append(note(t('当前暂不能新锁仓。可继续查看往期票据。','New stakes are unavailable. Previous tickets are still accessible.')));
      }
    }
    if (!tickets.length) root.append(note(t('第 ' + from + '–' + to + ' 轮没有锁仓票据。','No stake tickets in rounds ' + from + '–' + to + '.')));
    for (const ticket of [...tickets].sort((a,b) => b?.roundId - a?.roundId)) {
      if (!active() || seq !== revision) return;
      const n = ticket?.roundId;
      if (!Number.isInteger(n) || n < from || n > to || tickets.filter(item => item?.roundId === n).length !== 1) continue;
      ticketPanel(ticket, orders?.some(o => o.roundId === n), seq);
    }
    const pages = element('div','tx-actions');
    if (from > 1) pages.append(button(t('更早 8 轮','Older rounds'), () => refresh(from - 1)));
    if (to < id) pages.append(button(t('较新轮次','Newer rounds'), () => refresh(Math.min(id, to + 8))));
    root.append(pages);
  }

  async function verify(order) {
    connected();
    const result = await client.post('/api/cards/stake-verify', { walletAddress: wallet, intentId: order.intentId });
    connected();
    requireState(result?.intentId === order.intentId && result.walletKey === wallet && result.roundId === order.roundId &&
      result.totalFaceRaw === order.totalFaceRaw && result.status === 'VERIFIED' && result.cardVerified === true && result.stakeTxHash);
    return t('链上入金和票据已确认，冲关卡已核销。','Deposit and ticket confirmed. Cards consumed.');
  }

  function recovery(order) {
    const block = panel(roundName(order.roundId) + t(' · 待核销',' · Pending verification'));
    const status = note(order.reconciliationStatus === 'REVIEW'
      ? t('正在复核，卡片仍锁定。','Under review. Cards stay locked.')
      : retry);
    block.insertAdjacentHTML('beforeend',reference(t,t('原单','Order'),'intent',order.intentId));
    block.append(line(t('锁仓额度','Stake'), ...amount(order.totalFaceRaw)),status);
    block.append(button(t('核验原单','Check original order'), async () => {
      try {
        notice.textContent = await verify(order);
        await refresh();
      } catch (err) {
        status.textContent = feedback(err);
        // The list intentionally hides whether signing started. Only an
        // explicit server response can identify a cancellable reservation.
        if (canSign && err.code === 'STAKE_NOT_PREPARED' && order.reconciliationStatus === 'PENDING' && !block.querySelector('[data-cancel]')) {
          status.textContent = t('此单还未准备签名，可以撤销并释放卡片。','Signing has not started. Cancel to release the cards.');
          const cancel = button(t('撤销未签订单','Cancel unsigned order'), async () => {
            connected();
            const result = await client.post(stakePath + '/' + order.intentId + '/cancel', {});
            requireState(result?.intentId === order.intentId && ['CANCELLED','EXPIRED'].includes(result.status));
            notice.textContent = t('订单已关闭，请核对卡片状态。','Order closed. Check your cards.');
            await refresh();
          });
          cancel.dataset.cancel = 'true';
          block.append(cancel);
        }
      }
    }));
  }

  async function recheck(n) {
    connected();
    requireState(canSign);
    const [c, round] = await Promise.all([client.get('/api/config'), client.get('/api/rounds/' + n)]);
    connected();
    requireState(validConfig(c) && validRound(round,n));
    const u = await client.get(ticketQuery(n,n)+'&fresh=1');
    connected();
    requireState(validUser(u) && u.ticketRange.fromRound === n && u.ticketRange.toRound === n &&
      u.tickets.every(ticket => ticket?.roundId === n));
    return { c, round, u };
  }

  function picker(items, portfolio) {
    const block = panel(roundName(id) + t(' · 插卡锁仓',' · Stake with cards'));
    const owned = items.filter(c => c?.status === 'OWNED' && c.ownerUserId === wallet &&
      (!c.ownerWalletKey || c.ownerWalletKey === wallet) && cardId.test(c.cardId) && /^T[1-5]$/.test(c.tier) &&
      uint(c.faceValueRaw) && c.faceValueRaw === cards.tiers?.[c.tier]?.faceValueRaw && BigInt(c.faceValueRaw) >= 100000000000n);
    block.append(line(t('钱包可用','Available'),...amount(portfolio.a9BalanceRaw)));
    if (!owned.length) {
      block.append(note(t('还没有可插入的冲关卡。','No eligible cards yet.')));
      return;
    }
    block.append(note(t('每轮只可参加一次，最多 3 张，新人免费卡限 1 张。卡片提供额度，锁仓 A9 从钱包扣除。',
      'One entry per round. Use up to three cards, including one free starter. You supply the A9 from your wallet.')));
    const slots = [];
    const total = line(t('锁仓合计','Total stake'),'');
    total.setAttribute('aria-live','polite');
    total.setAttribute('aria-atomic','true');
    const info = note('');
    info.classList.add('stake-gap');
    const submit = button(t('核对锁仓','Review stake'), () => reviewStake(selected(),portfolio), true);
    const selected = () => slots.map(({value}) => value && owned.find(c => c.cardId === value)).filter(Boolean);
    // Read the native selections once. Looking up option.index or select.value
    // for each card can walk the whole list for every option.
    let restricted = new Set();
    const update = () => {
      const chosen = selected();
      const hasStarter = chosen.some(c => c.sourceKind === 'NEWBIE_FREE');
      const ids = new Set(chosen.map(c => c.cardId));
      const next = new Set();
      for (let i = 0; i < owned.length; i++) {
        const c = owned[i];
        if (ids.has(c.cardId) || (hasStarter && c.sourceKind === 'NEWBIE_FREE')) next.add(i);
      }
      // Index zero is the empty choice. Revisit previously restricted cards
      // as well, so removing a starter releases all the other starters.
      for (const i of next) restricted.add(i);
      for (const slot of slots) {
        const value = slot.value;
        for (const i of restricted) {
          const option = slot.options[i+1];
          const disabled = next.has(i) && value !== owned[i].cardId;
          if (option.disabled !== disabled) option.disabled = disabled;
        }
      }
      restricted = next;
      const value = chosen.reduce((sum,c) => sum + BigInt(c.faceValueRaw),0n);
      [total.lastElementChild.textContent,total.lastElementChild.title]=a9Line(value);
      const short = value - BigInt(portfolio.a9BalanceRaw);
      info.replaceChildren();
      if (short>0n) {
        const [text,exact]=a9Line(short);
        const gap=element('strong','',t('还差 ','Short by ')+text);
        gap.title=exact;
        const link=element('a','inline',t('去宝箱商城补齐 ↗','Get A9 in the shop ↗'));
        link.href='#/market';
        info.append(gap,link);
      }
      submit.disabled = !chosen.length || short > 0n || !windowOpen(current);
    };
    const options = document.createDocumentFragment();
    options.append(new Option(t('未插入','Empty'),''));
    for (const c of owned) {
      const source = c.sourceKind === 'NEWBIE_FREE' ? t('新人 ','Free ') : '';
      const [text,exact]=amount(c.faceValueRaw);
      const option=new Option(source+c.tier+' · '+text+' · '+c.cardId.slice(-6),c.cardId);
      option.title=exact;
      options.append(option);
    }
    for (let index = 1; index <= 3; index++) {
      const label = element('label','bill-row stake-slot');
      const caption = element('span','slot-label',t('卡槽 ','Slot ') + index);
      const preview = element('span','slot-face');
      preview.setAttribute('aria-hidden','true');
      caption.prepend(preview);
      const select = element('select','btn');
      select.append(index === 3 ? options : options.cloneNode(true));
      select.addEventListener('change',()=>{
        update();
        // Mirror the native selection only. The select remains the source of truth.
        const value=select.value;
        const card=owned.find(c=>c.cardId===value);
        preview.classList.toggle('released',!card && preview.hasChildNodes());
        preview.innerHTML=card ? cardFace(card.tier,card.faceValueRaw) : '';
      });
      slots.push(select);
      label.append(caption,select);
      block.append(label);
    }
    block.append(total,line(attached,'0.30 GRAM'),info,submit);
    update();
  }

  function reviewStake(chosen, portfolio) {
    const ids = chosen.map(c => c.cardId);
    const value = chosen.reduce((sum,c) => sum + BigInt(c.faceValueRaw),0n);
    requireState(windowOpen(current) && ids.length > 0 && ids.length <= 3 && new Set(ids).size === ids.length &&
      chosen.filter(c => c.sourceKind === 'NEWBIE_FREE').length <= 1 && value <= BigInt(portfolio.a9BalanceRaw));
    let order, used = false;
    const seq = revision;
    return present({
      title:t('确认插卡锁仓','Confirm stake'),
      rows:[[t('轮次','Round'),String(id)], [t('消耗冲关卡','Cards consumed'),chosen.map(c => c.tier + ' · ' + c.cardId).join(', ')],
        [t('从钱包锁仓','Stake from wallet'),...a9Line(value)],[attached,'0.30 GRAM'],
        [t('我的 A9 钱包','My A9 wallet'),portfolio.jettonWallet,null,'wallet'],[t('锁仓合约','Controller'),config.contracts.roundController],
        [t('未通关','Failed round'), t('按入账时段损失 5% 或 10%','Lose 5% or 10% depending on deposit time')],
        [t('提前解押','Early exit'),t('退还 85%，销毁 15%，本轮不可重入','85% returned, 15% burned. No re-entry.')]],
      async prepare() {
        requireState(!used && revision === seq && canStake, 'STAKE_NOT_PREPARABLE');
        used = true;
        const { c, round, u } = await recheck(id);
        requireState(allowStake(c) && windowOpen(round) && round.stakeCloseAt === current.stakeCloseAt &&
          !u.tickets.length && validWallet(u) && u.jettonWallet === portfolio.jettonWallet &&
          address(u.jettonWallet) === await pinnedWalletAddress({ owner:wallet, jettonMaster:master }) &&
          chosen.every(card => c.questCards.tiers?.[card.tier]?.faceValueRaw === card.faceValueRaw));
        requireState(BigInt(u.a9BalanceRaw) >= value, 'INSUFFICIENT_A9');
        connected();
        requireState(seq === revision);
        try {
          order = await client.post(stakePath, { walletAddress:wallet, roundId:id, cardIds:ids });
          connected();
          requireState(orderId.test(order?.intentId) && order.status === 'PENDING' && order.cardVerified === false &&
            order.walletKey === wallet && address(order.walletAddress) === wallet && order.roundId === id &&
            order.cardIds?.length === ids.length && ids.every((v,i) => v === order.cardIds[i]) &&
            order.requiredStakeA9Raw === String(value) && order.totalFaceRaw === String(value) &&
            order.stakeQueryId === BigInt('0x' + order.intentId.slice(4)).toString() &&
            Number.isSafeInteger(order.expiresAt) && order.expiresAt > now() + 30 && windowOpen(round) && seq === revision);
          const prepared = await client.post(stakePath + '/' + order.intentId + '/signing-prepare',{walletAddress:wallet});
          connected();
          requireState(seq === revision && prepared?.intentId === order.intentId && prepared.prepared === true &&
            prepared.expiresAt === order.expiresAt && windowOpen(round));
          const transaction = buildV15StakeTx({ userJettonWallet:u.jettonWallet, userAddress:wallet, roundController:rc,
            amountA9Raw:String(value), queryId:BigInt(order.stakeQueryId), roundId:id, network:'mainnet',
            protocolVersion:'v17.5', stakeCloseAt:round.stakeCloseAt, expiresAt:order.expiresAt, nowSec:now() });
          return { action:'stake', refId:order.intentId, queryId:order.stakeQueryId, roundId:id, transaction };
        } finally {
          // A lost response, rejection in the wallet or interrupted tab must
          // leave a path back to the original order without a second transfer.
          if (active() && seq === revision) void refresh();
        }
      },
      async after() {
        let message;
        try { message = await verify(order); }
        catch (err) { message = feedback(err); }
        notice.textContent = message;
        if (active()) await refresh();
        return message;
      },
    });
  }

  function ticketPanel(ticket, unresolved, seq) {
    const n = ticket.roundId;
    const block = panel(roundName(n) + t(' · 锁仓票据',' · Stake ticket'));
    block.append(line(t('原锁仓','Original stake'),...amount(ticket.amountRaw)));
    if (ticket.exited === true) return block.append(note(t('已提前解押，本轮不能重复参加。','Exited early. Re-entry is unavailable.')));
    if (ticket.pending !== false || unresolved) return block.append(note(t('等待链上确认，请勿重复操作。','Waiting for confirmation. Do not repeat the transaction.')));
    if (ticket.exited !== false || ticket.owner !== wallet || ticket.rc !== rc || ticket.protocolVersion !== 'v17.5' ||
        !address(ticket.ticketAddress) || address(ticket.ticketAddress) !== ticket.ticketAddressRaw || ticket.roundState === 'UNKNOWN') {
      return block.append(note(t('票据数据待核实。','Ticket data is unverified.')));
    }
    const exit = n === id && windowOpen(current) && validRound(current,n) && exitQuote(ticket);
    const claim = claimQuote(ticket);
    const rows = exit
      ? [[t('返还 85%','85% returned'),...amount(ticket.earlyExitRefundRaw)],[t('销毁 15%','15% burned'),...amount(ticket.earlyExitBurnRaw)]]
      : [[t('可领本金','Claimable principal'),...amount(ticket.claimablePrincipalRaw)],
         [t('可领奖励','Unlocked reward'),...amount(ticket.claimableRewardRaw)],[t('未解锁奖励','Locked reward'),...amount(ticket.lockedRemainingRaw)]];
    block.append(...rows.map(pair => line(...pair)));
    if (!claim && !exit) return block.append(note(t('目前没有可操作的款项。','No action is available right now.')));
    if (!canSign) return;
    const title = exit ? t('提前解押','Exit early') : t('普通领取','Claim unlocked A9');
    const warning = exit ? t('卡片不返还，本轮不可重入。','Cards are consumed. No re-entry this round.')
      : t('解锁额随时间变化，到账请核对钱包回执。','Rewards unlock over time. Check your wallet receipt for actual credits.');
    block.append(note(warning));
    block.append(button(title, () => {
      let used = false;
      return present({
        title, rows:[[t('轮次','Round'),String(n)], ...rows, [attached,exit ? '0.34 GRAM' : '0.22 GRAM'],
          [t('票据合约','Ticket contract'),ticket.ticketAddress],[t('须知','Note'),warning]],
        existing:true,
        async prepare() {
          requireState(!used && seq === revision, 'SIGNING_INTENT_INVALID');
          used = true;
          const { round, u } = await recheck(n);
          const state = u.tickets[0];
          const expected = await pinnedTicketAddress({ owner:wallet, rc, roundId:n });
          connected();
          requireState(seq === revision && u.tickets.length === 1 && state?.owner === wallet && state.rc === rc &&
            state.protocolVersion === 'v17.5' && state.ticketAddressRaw === expected && address(state.ticketAddress) === expected &&
            state.ticketAddress === ticket.ticketAddress && state.amountRaw === ticket.amountRaw &&
            state.principalDone === ticket.principalDone && state.rewardClaimedRaw === ticket.rewardClaimedRaw &&
            state.pending === false && state.exited === false && state.roundState === round.state &&
            (exit ? windowOpen(round) && round.stakeCloseAt === current.stakeCloseAt && exitQuote(state) :
              claimQuote(state) && round.pendingDeposits === 0 && state.claimablePrincipalRaw === ticket.claimablePrincipalRaw &&
              BigInt(state.claimableRewardRaw) >= BigInt(ticket.claimableRewardRaw)));
          const queryId = (crypto.getRandomValues(new BigUint64Array(1))[0] || 1n).toString();
          const transaction = (exit ? buildV17EarlyExitTx : buildV175ClaimTx)(state.ticketAddress, BigInt(queryId),
            { network:'mainnet', nowSec:now(), stakeCloseAt:round.stakeCloseAt });
          return { action:exit ? 'early_exit' : 'claim', refId:expected, roundId:n, queryId, transaction };
        },
        async after() {
          connected();
          const status = t('已向钱包提交，请核对票据和钱包收款回执。','Submitted to wallet. Check your ticket and wallet receipt.');
          notice.textContent = status;
          await refresh(Math.min(id,n + 7));
          return status;
        },
      });
    }, !exit));
  }
  await refresh();
}
