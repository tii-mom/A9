import {addressKey, parseTonAddress} from './ton-address.mjs';
import {assertTeamBinding, checkTeamGroup, createTelegramBotGroupVerifier} from './social-store.mjs';

// A restricted squad stays restricted when grants expire or are removed.
// Keep the scope in place when closing a trial. Neither setting grants global access.
const publicId = /^(?:G|T|TM|TEAM)-[A-Z0-9-]{1,32}$/;

export function restrictedTeam(env, id) {
  const scope = env.A9_RESTRICTED_TEAM_IDS;
  if (scope == null && env.A9_TEAM_JOIN_GRANTS == null) return false;
  if (typeof scope !== 'string' || typeof id !== 'string') return true;
  const ids = scope.split(',').map(s=>s.trim());
  if (ids.some(s=>!publicId.test(s)) || ids.includes(id)) return true;
  // Do not silently return a partially removed trial to global public access.
  if (env.A9_TEAM_JOIN_GRANTS) {
    try { return Object.hasOwn(JSON.parse(env.A9_TEAM_JOIN_GRANTS),id); }
    catch { return false; } // The valid scope above remains authoritative.
  }
  return false;
}

function granted(env, id, wallet, now) {
  if (typeof env.A9_RESTRICTED_TEAM_IDS !== 'string' || !publicId.test(id)) return false;
  const ids = env.A9_RESTRICTED_TEAM_IDS.split(',').map(s=>s.trim());
  if (!ids.every(s=>publicId.test(s)) || !ids.includes(id)) return false;
  let grants;
  try { grants = JSON.parse(env.A9_TEAM_JOIN_GRANTS); } catch { return false; }
  const grant = grants?.[id];
  if (!grant || !Number.isSafeInteger(grant.until) || grant.until > 9999999999 ||
      grant.until <= now || !Array.isArray(grant.wallets)) return false;
  let approved = false;
  for (const value of grant.wallets) {
    const parsed = typeof value==='string' && parseTonAddress(value);
    if (!parsed || (env.A9_NETWORK==='mainnet' && parsed.testOnly)) return false;
    if (addressKey(value)===addressKey(wallet)) approved = true;
  }
  return approved;
}

// No cached permission, no group writes, and no calls to the captain reward route.
// Only trial members trigger a live check. GET must still display membership on failure.
export async function teamAccess(ctx, id, wallet, member = null) {
  const {env, socialStore, identityStore, nowSec} = ctx;
  const start = Date.now();
  const allowed = () => granted(env,id,wallet,nowSec+Math.max(0,Math.floor((Date.now()-start)/1000)));
  if (!allowed()) return {status:'closed'};
  const group = member || await socialStore.getTeamById(id);
  if (!group) return {status:'missing'};
  if (group.bindStatus!=='bound' || !group.tgChatId || !/^@[A-Za-z0-9_]+$/.test(group.tgGroupHandle || ''))
    return {status:'invalid'};
  try {
    const telegramUserId = await identityStore.getTelegramUserIdByWallet(group.captainWallet);
    if (!telegramUserId) return {status:'invalid'};
    const deadline = AbortSignal.timeout(4500);
    const verifier = ctx.telegramGroupVerifier || createTelegramBotGroupVerifier(env.A9_BOT_TOKEN,
      url => globalThis.fetch(url,{signal:deadline}));
    const check = await checkTeamGroup(verifier, {teamId:id, tgChatId:group.tgChatId,
      tgGroupHandle:group.tgGroupHandle, telegramUserId});
    if (!check.botInGroup || !check.operatorIsAdmin || String(check.chatId)!==group.tgChatId ||
        check.groupHandle!==group.tgGroupHandle) return {status:'invalid'};
    if (await identityStore.getTelegramUserIdByWallet(group.captainWallet)!==telegramUserId)
      return {status:'invalid'};
    // The owner could have switched squads while the Telegram check was in flight.
    if (member) {
      const current = await socialStore.getTeamByWallet(wallet);
      if (current?.teamId!==id) return {status:'invalid'};
      assertTeamBinding(id,group,current);
    }
    if (deadline.aborted) return {status:'unavailable'};
    return allowed() ? {status:'ready',group} : {status:'closed'};
  } catch (error) {
    return {status:error?.code==='GROUP_CHANGED'?'invalid':'unavailable'};
  }
}
