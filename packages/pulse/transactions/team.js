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
      return t('入队满 7 天后可换队。','Switch squads after 7 days.');
    case 'TEAM_NOT_FOUND':
      return t('找不到这支战队，请核对队号。','Squad not found. Verify the ID with the captain.');
    case 'PILOT_ACCESS_DENIED':
      return t('账号未开放试点，请向队长核对。','Not in the pilot. Check with the captain.');
    case 'TELEGRAM_NOT_LINKED':
      return t('先在金库提醒中关联 Telegram，再核验。','Link Telegram in Vault alerts, then retry.');
    case 'NOT_CAPTAIN':
      return t('请由本队队长操作。','Ask the squad captain to do this.');
    case 'NOT_GROUP_ADMIN':
      return t('队长的 Telegram 账号须为群主或管理员。','The captain must own or administer the linked group.');
    case 'BOT_NOT_IN_GROUP':
      return t('核对群号，确保 @A9_TonBot 已入群、可发言和查询管理员。','Verify the group ID. Allow @A9_TonBot to post and check admins in the group.');
    case 'GROUP_ALREADY_BOUND':
      return t('该群已绑定其他战队，请联系群主。','Group in use by another squad. Contact the owner.');
    case 'TELEGRAM_CHECK_UNAVAILABLE':
      return t('群权限暂时无法确认，稍后重试。','Group check unavailable. Try again later.');
    case 'GROUP_CHANGED':
      return t('群权限有变，请联系队长重新核验。','Permissions changed. Ask the captain to verify again.');
    default: return '';
  }
}
