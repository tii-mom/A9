// Private A9 menu only. The command list is also the source for the offline Bot API payload.
export const commands = {
  start:['主菜单','Main menu'], status:['本轮冲关','Quest status'], market:['秘境与交易','Realms and trading'],
  vault:['金库','Vault'], orders:['购买订单','Purchase orders'], trade:['买卡','Buy cards'],
  sell:['卖卡','Sell cards'], history:['交易订单','Trade orders'], fusion:['合成','Fusion'],
  team:['我的战队','My squad'], profile:['我的资产','My assets'], rules:['玩法','Guide'], help:['帮助与安全','Help and safety'],
};
const extra = new Set(['vault','orders','trade','sell','history','fusion']);
export const shortcut = command => extra.has(command);
export function isMainnetPrivate(env,type,handle) {
  return env.A9_ENVIRONMENT==='production' && env.A9_NETWORK==='mainnet' && type==='private' &&
    handle==='A9_TonBot' && env.A9_TG_BOT_HANDLE?.replace(/^@/,'')===handle &&
    String(env.A9_PUBLIC_ORIGIN).replace(/\/+$/,'')==='https://app.a9.lat';
}
export function mainnetMenu({entry,command,safePayload,isEn,blindShop,t9=null}) {
  const t=(zh,en)=>isEn?en:zh;
  const labels={...commands,round:['冲关','Quest'],market:blindShop?['秘境','Realms']:['宝箱商城','Chests'],
    warmup:['预热','Warm-up'],claim:['领奖','Claim'],boxes:['我的秘境','My realms']};
  const label=k=>labels[k][isEn?1:0];
  const tile=k=>entry(label(k),'a9_'+k);
  const hint=(safePayload||'round').replace(/^a9_/,'');
  if (command==='start') {
    const first=Object.hasOwn(labels,hint)&&!['start','help','status'].includes(hint)?hint:'round';
    const action=hint.startsWith('assist_ch_') ? t('为好友助力','Help a friend') :
      hint.startsWith('shop_chest_') ? t('查看秘境','View realm') : t('进入','Open ')+label(first);
    const primary=entry(action,t9&&safePayload==='t9'?'a9_round':safePayload||'a9_round','success');
    const rows=[['market','vault','orders'],['trade','sell','fusion'],['team','rules','site']];
    // Keep the original invite/assist payload on the primary action. Swap the
    // selected shortcut for Quest instead of showing the same action twice.
    return {replyText:t('A9 · 冲关与战队\n购买订单在金库，交易订单在市场。','A9 · Quest & Squad\nFind purchases in Vault and trades in Market.'),
      inlineKeyboard:[[primary], ...rows.map(row=>row.map(k=> k==='site'
        ? {text:t('A9 官网','A9 Website'),url:'https://a9.lat'} : tile(k===first?'round':k))),
        ...(t9?[[{text:t('打开 T9','Open T9'),web_app:{url:'https://t9.lat/'}}]]:[])],
      welcomePhoto:'https://a9.lat/share/a9-mainnet-1200x630.png'};
  }
  if (!shortcut(command)) return null;
  const related={vault:['orders','history'],orders:['history','market'],history:['orders','trade'],
    trade:['sell','history'],sell:['trade','history'],fusion:['vault','trade']};
  return {replyText:'A9 · '+label(command),welcomePhoto:null,
    inlineKeyboard:[[entry(label(command),'a9_'+command,'success')],related[command].map(tile)]};
}
