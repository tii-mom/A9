// A9 only, in raw units. A returned stake is not a reward. GRAM stays separate.
function units(value) {
  if (typeof value === 'bigint') return value;
  return typeof value === 'string' && /^-?\d+$/.test(value) ? BigInt(value) : null;
}

export function netChange(amount, cost) {
  const delta = units(amount);
  const spent = units(cost);
  return delta === null || spent === null || spent < 0n ? null : delta - spent;
}

// Only a matched, per-card purchase receipt can establish the A9 cost.
// Never distribute a chest's GRAM price or infer a cost from a current listing.
export function cardCost(cards) {
  if (!cards?.length) return null;
  const seen = new Set();
  const orders = new Set();
  let cost = 0n;
  for (const card of cards) {
    const receipt = card?.purchase;
    const paid = units(receipt?.paidRaw);
    if (!receipt?.listingId || !card.cardId || receipt.cardId !== card.cardId ||
        seen.has(card.cardId) || orders.has(receipt.listingId) || paid === null || paid < 0n) return null;
    seen.add(card.cardId);
    orders.add(receipt.listingId);
    cost += paid; // The market fee was already included in the purchase price.
  }
  return cost;
}

// A shortfall on the purchase itself is distinct from a shortfall on entry.
export function principalGap(balance, price, principal) {
  const left = netChange(balance, price);
  const required = units(principal);
  if (left === null || left < 0n || required === null || required <= 0n) return null;
  return left < required ? required - left : 0n;
}

// The first-round illustration uses only the cards and A9 in this chest.
// Check legal combinations rather than assuming all face values fit the balance.
export function chestPlan(baseRaw, groups, tiers) {
  const budget = units(baseRaw);
  if (budget === null || budget < 0n || !groups?.length) return null;
  let best = 0n;
  let cards = [];
  const count = groups.reduce((sum, group) => sum + group.count, 0);
  function visit(start, stake, chosen) {
    if (stake > best) {
      best = stake;
      cards = chosen;
    }
    if (chosen.length === 3) return;
    for (let i = start; i < groups.length; i++) {
      const group = groups[i];
      const next = stake + BigInt(tiers[group.tier].faceValueRaw);
      if (next <= budget && chosen.filter(t => t === group.tier).length < group.count)
        visit(i, next, [...chosen, group.tier]);
    }
  }
  visit(0, 0n, []);
  return { cards, stakeRaw: best, leftRaw: budget - best, cardsLeft: count - cards.length };
}
