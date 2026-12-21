// Never pass the launch query, Telegram fragment or an arbitrary URL to a wallet.
const routes = new Set(['#/round','#/market','#/market/history','#/rewards','#/team',
  '#/profile','#/records','#/settings','#/rules','#/team/invite','#/team/bind-tg']);

export function walletReturn(surface, {origin,hash}) {
  if (surface === 'mini' && origin === 'https://app.a9.lat') {
    // The SDK uses tg://resolve for native mobile Telegram. Pin it even
    // when Telegram launch detection is unavailable after a route change.
    return {returnStrategy:'tg://resolve',twaReturnUrl:'https://t.me/A9_TonBot'};
  }
  if (surface === 'web' && origin === 'https://a9.lat') {
    const route = String(hash).split('?',1)[0];
    return {returnStrategy:'https://a9.lat/' + (routes.has(route) ? route : '#/round')};
  }
  // Local previews have no redirect target. The client independently denies login.
  return {returnStrategy:'none'};
}
