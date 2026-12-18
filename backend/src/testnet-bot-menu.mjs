// Only the existing private A9 test bot opens the isolated phone app. Shared
// candidate API, wallet origin and group/production deep links stay independent.
import banner from './testnet-welcome.json' with { type: 'json' };

const PHONE = 'https://a9-v174-c-phone.348421501.workers.dev';
const destinations = {
  round: 'round', warmup: 'round', rules: 'round', vault: 'vault', profile: 'vault',
  claim: 'vault', market: 'market', trade: 'trade', orders: 'orders', sell: 'sell',
  fusion: 'fusion', team: 'team',
};

// Reuse immutable bytes within the isolate. Avoid decoding the photo per chat.
let photo;
function welcomeImage() {
  if (!photo) {
    const raw = atob(banner.jpeg);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    photo = new Blob([bytes], { type: 'image/jpeg' });
  }
  return photo;
}

export function testnetBotMenu({ env, botHandle, chatType, command, rawArg, isEn }) {
  if (env.A9_ENVIRONMENT !== 'candidate' || env.A9_NETWORK !== 'testnet' ||
      botHandle !== 'A9_TestnetBot' || chatType !== 'private' ||
      env.A9_PUBLIC_ORIGIN !== 'https://a9-v17-testnet-candidate.pages.dev') return null;

  const t = (zh, en) => isEn ? en : zh;
  const names = {
    round: t('冲关', 'Quest'), vault: t('金库', 'Vault'), market: t('市场', 'Market'),
    team: t('战队', 'Squad'), trade: t('交易', 'Trade'), orders: t('订单', 'Orders'),
    sell: t('卖卡', 'Sell'), fusion: t('合成', 'Fusion'),
  };
  // A fragment query separates the route from Telegram's appended launch data.
  // Never pass referral, wallet or order identifiers to the isolated account.
  function open(page, label = names[page]) {
    return { text: label, web_app: { url: PHONE + '/#/' + page + '?from=bot' } };
  }
  const main = (page) => [{ ...open(page, t('进入' + names[page], 'Open ' + names[page])), style: 'success' }];
  const safety = t('仅用测试资产，请勿转入真实资金。', 'Test assets only. Do not send real funds.');
  if (command === 'start') {
    const hint = rawArg.replace(/^a9_/, '');
    const first = Object.hasOwn(destinations, hint) ? destinations[hint] : 'round';
    const links = ['round', 'vault', 'market', 'team'].filter(page => page !== first).map(page => open(page));
    if (links.length === 3) links.push({ text: t('A9 官网', 'A9 Website'), url: 'https://a9.lat' });
    return {
      replyText: [
        t('A9 测试网  ·  玩法 /rules', 'A9 Testnet  ·  Guide /rules'),
        t('在市场获取冲关卡，到金库查看票据。', 'Find Quest Cards in Market and tickets in Vault.'),
        safety,
      ].join('\n'),
      inlineKeyboard: [main(first), links.slice(0, 2), links.slice(2)],
      welcomePhoto: welcomeImage(),
    };
  }

  // Do not pair shared v17.3 status or claims with v17.4 testnet buttons.
  const pages = {
    status: ['round', t('在冲关页查看快速轮进度和剩余时间。', 'Open Quest for the current round and time remaining.')],
    market: ['market', t('选宝箱，查看随箱冲关卡和费用，确认前核对实付。', 'Review the chest, included Quest Cards and total cost before confirming.')],
    profile: ['vault', t('连接测试钱包后，可查看冲关卡、票据和可领取金额。', 'Connect your test wallet to view cards, tickets and claimable amounts.')],
    team: ['team', t('连接测试钱包后查看战队。测试战队不关联 Telegram 群。', 'Connect your test wallet to view your squad. Test squads are not linked to Telegram groups.')],
    rules: ['round', t('选择冲关卡，锁入等额测试 A9。\n在冲关页查看本轮规则和风险，结算后到金库核对票据。', 'Select a Quest Card and lock the matching amount of test A9.\nCheck the round rules and risks in Quest, then review your ticket in Vault after settlement.')],
    help: ['round', t('/start 主菜单    /rules 玩法\n/status 冲关    /profile 金库\n/market 市场    /team 战队', '/start Menu    /rules Guide\n/status Quest    /profile Vault\n/market Market    /team Squad')],
  };
  if (!Object.hasOwn(pages, command)) return null;
  const [page, text] = pages[command];
  return { replyText: text + '\n\n' + safety, inlineKeyboard: [main(page)], welcomePhoto: null };
}
