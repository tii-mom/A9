// Internal offline counts for one approved A9 cohort and network. No click data,
// links, account keys or registration dates leave this function. UTC milliseconds
// except for listTeamMembersWithJoinTime(), whose existing contract uses seconds.
import {addressKey} from '../backend/src/ton-address.mjs';

// Only the offline time and completion checks are needed for phase one.
const DAY = 86_400_000;
// Catch unconverted D1 epoch seconds and preserve the four-digit ISO year.
const timeMs = time => Number.isSafeInteger(time) && time >= 1e12 && time < 253402300800000;
const identifier = key => typeof key === 'string' && key !== '' && key === key.trim();

function mondayUTC(nowMs) {
  const date = new Date(nowMs);
  return date.setUTCHours(0, 0, 0, 0) - (date.getUTCDay() + 6) % 7 * DAY;
}

const finalResult = event => event?.kind === 'challenge' &&
  (event.result === 'win' || event.result === 'loss');

function isConfirmed(event) {
  return finalResult(event) && event.valid === true && identifier(event.account) && timeMs(event.startedAt) &&
    timeMs(event.confirmedAt) && event.startedAt <= event.confirmedAt;
}


const week = 604800000;
const time = n => Number.isSafeInteger(n) && n>=1e12 && n<253402300800000;

// completeJoins and completeChallenges must cover the full history up to asOf.
// Omit unavailable histories. Never substitute the current roster for join history.
export function growthSummary({pilotAccounts,weekStart,asOf,currentMembers,completeJoins,completeChallenges,registeredAt}) {
  const accounts = new Set(pilotAccounts);
  if (typeof pilotAccounts==='string' || !accounts.size || [...accounts].some(a=>typeof a!=='string' || !a || addressKey(a)!==a) ||
      !time(weekStart) || mondayUTC(weekStart)!==weekStart || !time(asOf) || asOf<weekStart)
    throw Error('EXPECTED_APPROVED_COHORT_AND_UTC_WEEK');
  // Only the approved cohort defines identity. Resolve historical spellings
  // before filtering and grouping, without coercing objects into wallet IDs.
  function approvedKey(value) {
    if (typeof value!=='string' || !value || value!==value.trim()) return;
    if (accounts.has(value)) return value;
    const key=addressKey(value);
    if (accounts.has(key)) return key;
  }
  const registrations = new Map();
  for (const [value,at] of registeredAt ?? []) {
    const key=approvedKey(value);
    if (!key) continue;
    // Conflicting evidence must stay unknown regardless of input order.
    registrations.set(key,registrations.has(key) && registrations.get(key)!==at ? null : at);
  }
  const end = weekStart+week;
  const inWeek = at => at>=weekStart && at<end && at<=asOf;
  const byRegistration = set=>{
    if (!set) return null;
    const counts={total:set.size,new:0,existing:0,unknown:0};
    for (const a of set) {
      const at=registrations.get(a);
      counts[!time(at) || at>asOf ? 'unknown' : at<weekStart ? 'existing' : at<end ? 'new' : 'unknown']++;
    }
    return counts;
  };
  let current = currentMembers == null ? null : new Set();
  for (const {walletAddress,joinedAt} of currentMembers ?? []) {
    const account=typeof walletAddress==='string' && approvedKey(walletAddress.trim());
    if (!account) continue;
    const at=joinedAt*1000;
    if (!time(at)) { current=null; break; }
    if (inWeek(at)) current.add(account);
  }
  const firstJoins = new Map(), firstQuests = new Map(), active = new Set(), following = new Set();
  for (const {account:value,joinedAt} of completeJoins || []) {
    const account=approvedKey(value);
    if (!account) continue;
    if (!time(joinedAt)) throw Error('UNKNOWN_JOIN_TIME');
    if (joinedAt<=asOf && joinedAt<(firstJoins.get(account) ?? Infinity)) firstJoins.set(account,joinedAt);
  }
  for (const event of completeChallenges || []) {
    if (event.kind!=='challenge') continue;
    const account=approvedKey(event.account);
    if (!account) continue;
    const {confirmedAt} = event;
    if (!isConfirmed(event)) {
      if (['win','loss'].includes(event.result) && event.valid!==false) throw Error('UNKNOWN_SETTLEMENT');
      continue;
    }
    if (confirmedAt>asOf) continue;
    if (confirmedAt<(firstQuests.get(account) ?? Infinity)) firstQuests.set(account,confirmedAt);
    if (inWeek(confirmedAt)) active.add(account);
    if (confirmedAt>=end && confirmedAt<end+week) following.add(account);
  }
  const firstThisWeek = map => new Set([...map.keys()].filter(a=>inWeek(map.get(a))));
  const first = firstThisWeek(firstQuests);
  const retained = set => completeChallenges && asOf>=end+week ?
    byRegistration(new Set([...set].filter(a=>following.has(a)))) : null;
  return {
    pilotAccounts:accounts.size, registration:byRegistration(accounts), currentJoins:byRegistration(current),
    firstJoins:completeJoins ? byRegistration(firstThisWeek(firstJoins)) : null,
    firstChallenges:completeChallenges ? byRegistration(first) : null,
    active:completeChallenges ? byRegistration(active) : null,
    returning:completeChallenges ? byRegistration(new Set([...active].filter(a=>!first.has(a)))) : null,
    activeAgainNextWeek:retained(active), firstAgainNextWeek:retained(first)
  };
}
