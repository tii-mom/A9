// Offline only. The source supplies canonical A9 accounts and immutable team
// evidence at launch, never a join against today's team_members. All times in ms.
import { sign } from 'node:crypto';
import { addressKey } from '../backend/src/ton-address.mjs';

const DAY = 86_400_000;
const iso = time => new Date(time).toISOString();
// Catch unconverted D1 epoch seconds and preserve the four-digit ISO year.
const timeMs = time => Number.isSafeInteger(time) && time >= 1e12 && time < 253402300800000;
const identifier = key => typeof key === 'string' && key !== '' && key === key.trim();
const compatible = /^(?:G|T|TM|TEAM)-[A-Z0-9-]{1,32}$/;

export function mondayUTC(nowMs) {
  const date = new Date(nowMs);
  return date.setUTCHours(0, 0, 0, 0) - (date.getUTCDay() + 6) % 7 * DAY;
}

const finalResult = event => event?.kind === 'challenge' &&
  (event.result === 'win' || event.result === 'loss');
const excluded = new Set(['pending', 'unsettled', 'aborted', 'quit', 'early_exit', 'invalid']);

export function isConfirmed(event) {
  return finalResult(event) && event.valid === true && identifier(event.account) && timeMs(event.startedAt) &&
    timeMs(event.confirmedAt) && event.startedAt <= event.confirmedAt;
}

// T9 v1 publicName, kept local so the exporter never needs the T9 checkout.
// The name, ID and avatar still require explicit approval for publication.
function publicName(name) {
  if (typeof name !== 'string' || name.length > 32) return false;
  const text = name.normalize('NFKC');
  if (!/^[-\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator} _+()!~·•]+$/u.test(text) ||
      !/[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(text) ||
      /\p{Default_Ignorable_Code_Point}/u.test(text.replaceAll('\uFE0F', ''))) return false;
  const compact = text.replace(/[^\p{L}\p{N}]/gu, '');
  return !/\p{Nd}{6}|0x[0-9a-f]{6}|钱包|地址|私钥|助记词|群号|账号|邀请码|手机号|电话|邮箱|密码/iu.test(compact) &&
    !/(?:群组?|用户|telegram|tg|user|chat|group|account)id|wallet|invitecode|privatekey|apikey|password|email|uid\d/iu.test(compact);
}

function earlier(a, b) {
  return a.confirmedAt < b.confirmedAt || (a.confirmedAt === b.confirmedAt &&
    (a.startedAt < b.startedAt || (a.startedAt === b.startedAt && a.teamId < b.teamId)));
}

// complete must attest to platform-wide coverage for [weekStart, asOf],
// including private teams. A missing or ambiguous history cannot become zeros.
function aggregate({teams, events, complete, asOf}, now) {
  if (complete !== true || !Array.isArray(teams) || !teams.length || !Array.isArray(events))
    throw Error('INCOMPLETE_SOURCE');
  const start = mondayUTC(now);
  if (!timeMs(now) || !timeMs(asOf) || asOf < start || asOf > now || now - asOf >= 3_600_000)
    throw Error('STALE_OR_FUTURE_SNAPSHOT');
  const first = new Map();
  let gaps = 0;
  for (const event of events) {
    if (!event?.kind) { gaps++; continue; }
    if (event.kind !== 'challenge' || event.valid === false || excluded.has(event.result)) continue;
    const {account, teamId, verifiedAtStart, joinedAt, startedAt, confirmedAt} = event;
    if (timeMs(confirmedAt) && (confirmedAt < start || confirmedAt > asOf)) continue;
    if (verifiedAtStart === false || teamId === null) continue;
    if (!isConfirmed(event) || typeof teamId !== 'string' || !teamId || verifiedAtStart !== true ||
        !timeMs(joinedAt) || joinedAt === startedAt) {
      gaps++;
      continue;
    }
    if (joinedAt > startedAt) continue;
    const key = addressKey(account);
    const prior = first.get(key);
    if (!prior || earlier(event, prior)) first.set(key, event);
  }
  if (gaps) throw Error('UNPROVEN_RECORDS:' + gaps);
  const counts = new Map();
  for (const {teamId} of first.values()) counts.set(teamId, (counts.get(teamId) || 0) + 1);

  const rows = [], seen = new Set();
  let incompatibleTeams = 0;
  for (const {id, name, avatar, verified, public: approved} of teams) {
    if (typeof id !== 'string' || !id || seen.has(id)) throw Error('INVALID_OR_DUPLICATE_TEAM');
    seen.add(id);
    if (!compatible.test(id)) { incompatibleTeams++; continue; }
    if (verified !== true || approved !== true) continue;
    const count = counts.get(id) || 0;
    if (!publicName(name) || !Number.isInteger(avatar) || avatar < 2 || avatar > 20 ||
        count > 2_000_000_000 || rows.length >= 10_000) throw Error('UNSAFE_OR_OVERSIZED_BOARD');
    rows.push({id, name, avatar, count});
  }
  rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    board: {version: 1, source: 'a9', weekStart: iso(start), weekEnd: iso(start + 7 * DAY), asOf: iso(asOf), teams: rows},
    report: {records: events.length, uniqueAccounts: first.size, incompatibleTeams,
      publicTeams: rows.length, publicAccounts: rows.reduce((sum, row) => sum + row.count, 0)}
  };
}

// One exporter per signing session. Keep diagnostics outside the signed bytes.
export function createBoardExporter(privateKey, now = Date.now) {
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw Error('ED25519_KEY_REQUIRED');
  let last;
  return source => {
    const {board, report} = aggregate(source, now());
    const bytes = Buffer.from(JSON.stringify(board), 'utf8');
    const payload = bytes.toString('base64');
    if (last && (board.asOf < last.asOf || (board.asOf === last.asOf && payload !== last.payload)))
      throw Error('BOARD_ROLLBACK_OR_CONFLICT');
    const envelope = JSON.stringify({payload, signature: sign(null, bytes, privateKey).toString('base64')});
    if (Buffer.byteLength(envelope) > 4 * 1024 * 1024) throw Error('OVERSIZED_ENVELOPE');
    last = {asOf: board.asOf, payload};
    return {envelope, report};
  };
}
