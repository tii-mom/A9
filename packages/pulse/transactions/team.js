import {reportId} from './launch.js';

// A release must explicitly approve both the HTTPS origin and each public ID.
// Membership, a public Telegram handle and a bound bot are not publication consent.
export const reports = Object.freeze({t9Origin:'',publicTeamIds:[]});

export function reportLink(team) {
  const {t9Origin,publicTeamIds} = reports;
  if (!/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(t9Origin) ||
      typeof team?.teamId!=='string' || !reportId.test(team.teamId) || !publicTeamIds.includes(team.teamId) ||
      team.t9Access !== 'ready' || team.bindStatus !== 'bound' || !/^@[A-Za-z0-9_]+$/.test(team.tgGroupHandle || '')) return '';
  return t9Origin+'/#report/'+team.teamId;
}

export function teamIssue(code,t) {
  switch (code) {
    case 'TEAM_SWITCH_COOLDOWN':
      return t('加入当前战队满 7 天后才能换队，请届时再试。','Wait 7 days from joining your current squad before switching.');
    case 'TEAM_NOT_FOUND':
      return t('找不到这支战队，请向队长核对队号。','Squad not found. Check the ID with the captain.');
    case 'PILOT_ACCESS_DENIED':
      return t('此账号未开放试点，请联系队长核对资格。','This account is outside the pilot. Check eligibility with the captain.');
    case 'TELEGRAM_NOT_LINKED':
      return t('请先在金库的提醒设置中关联 Telegram，再回来核验。','Link Telegram in Vault alerts, then retry.');
    case 'NOT_CAPTAIN':
      return t('请由本队队长操作。','Ask the squad captain to do this.');
    case 'NOT_GROUP_ADMIN':
      return t('队长关联的 Telegram 账号须为群主或管理员。','The captain’s linked Telegram account must own or administer the group.');
    case 'BOT_NOT_IN_GROUP':
      return t('请核对群号，确保 @A9_TonBot 在群内、可发言并能查询管理员。','Check the group ID and allow @A9_TonBot to post and check admins in the group.');
    case 'GROUP_ALREADY_BOUND':
      return t('该群已绑定其他战队，请向群主核对。','Another squad uses this group. Check with its owner.');
    case 'TELEGRAM_CHECK_UNAVAILABLE':
      return t('群权限暂时无法确认，请稍后重试。','Group check unavailable. Try again shortly.');
    case 'GROUP_CHANGED':
      return t('群权限已变化，请联系队长重新核验。','Group permissions changed. Ask the captain to verify again.');
    default: return '';
  }
}
