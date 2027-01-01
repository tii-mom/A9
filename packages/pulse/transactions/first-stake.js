// Opening plans never enter this clock. Only a fresh, validated actual round
// can advance it. Account for the whole round trip on a signing read so a
// delayed response cannot lengthen the 30-second safety window.
export function stakeClock(snapshot, received = performance.now()) {
  let mark = received, server = snapshot?.updatedAt;
  let measured = snapshot?.chainReadAt, issued = server;
  const time = () => {
    const elapsed = performance.now() - mark;
    return elapsed >= 0 && Number.isFinite(server) && server >= 1e12 ? server + elapsed : NaN;
  };
  return {
    milliseconds: time,
    seconds: () => Math.floor(time() / 1000),
    sync(round, started, ttl = 15000) {
      if (!Number.isSafeInteger(round?.updatedAt) || round.updatedAt < issued ||
          !Number.isSafeInteger(round.chainReadAt) || round.chainReadAt > round.updatedAt || round.chainReadAt < measured) return false;
      const at = performance.now();
      const next = Math.max(time(), round.updatedAt + at - started);
      if (!Number.isFinite(next) || started > at || next - round.chainReadAt >= ttl) return false;
      measured = round.chainReadAt;
      issued = round.updatedAt;
      server = next;
      mark = at;
      return true;
    },
  };
}

// The v17.5 contract source and the current disclosure use these terms.
// A contradictory quote requires fresh approval, never an inferred fee.
export function firstStakeTerms(config, round, surface) {
  return round?.roundId === 1 && round.state === 'STAKING_OPEN' && config?.checkoutChannels?.[surface] === true &&
    !config.stale && !config.degraded && round.mode !== 'demo' &&
    !config.paused && !config.emergencyPaused && !round.paused &&
    round.earlyWindowSeconds === config.earlyWindowSeconds && config.earlyWindowSeconds === 21600 &&
    round.earlyCloseAt === round.stakeOpenAt + round.earlyWindowSeconds && round.observationStart === round.stakeCloseAt &&
    round.stopLoss?.earlyBurnBps === config.failEarlyBurnBps && config.failEarlyBurnBps === 500 &&
    round.stopLoss.lateBurnBps === config.failLateBurnBps && config.failLateBurnBps === 1000 &&
    round.stopLoss.earlyExitBurnBps === config.earlyExitBurnBps && config.earlyExitBurnBps === 1500 &&
    Number.isSafeInteger(round.updatedAt) && round.updatedAt >= 1e12 && Number.isSafeInteger(config.syncedAt) &&
    config.syncedAt <= round.updatedAt + 5000 && round.updatedAt - config.syncedAt < 60000 &&
    Number.isSafeInteger(round.chainReadAt) && round.updatedAt >= round.chainReadAt &&
    round.updatedAt - round.chainReadAt < 15000 && round.stakeOpenAt * 1000 <= round.updatedAt &&
    round.secondsRemaining === round.stakeCloseAt - round.updatedAt / 1000 &&
    round.targetLocked === true && typeof round.targetPriceUsdE8 === 'string' && /^[1-9]\d{0,35}$/.test(round.targetPriceUsdE8);
}

// Match by exact serial, never by tier, order in a list or aggregate amount.
// At most three cards are checked. Do not keep another index of the inventory.
export function changedCards(chosen, items, valid, t) {
  const issues = [];
  for (const expected of chosen) {
    const matching = items.filter(item => item?.cardId === expected.cardId);
    const card = matching[0];
    let reason;
    if (!card) reason = t('已转出或不在金库','Transferred or missing');
    else if (matching.length !== 1) reason = t('卡号重复','Duplicate ID');
    else if (card.status !== 'OWNED') {
      reason = card.status === 'LISTED' ? t('已上架','Listed') :
        card.status === 'SOLD' ? t('已售出','Sold') :
        card.status === 'FROZEN' ? t('已冻结','Frozen') :
        ['CONSUMED','USED'].includes(card.status) ? t('已消耗','Consumed') : t('暂不可用','Unavailable');
    } else if (card.tier !== expected.tier || card.faceValueRaw !== expected.faceValueRaw)
      reason = t('档位或面值已变','Tier or amount changed');
    else if (card.sourceKind !== expected.sourceKind) reason = t('卡源已变','Source changed');
    else if (!valid(card)) reason = t('归属或条件已变','Ownership or terms changed');
    if (reason) issues.push(expected.cardId+' · '+reason);
  }
  return issues.join(' / ');
}
