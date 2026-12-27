export function walletSurface(origin) {
  if (origin === 'https://app.a9.lat') return 'mini';
  if (origin === 'https://a9.lat') return 'web';
}

// Resume the originating app rather than opening a new tab without our session.
export function walletReturn(surface, {origin}, platform) {
  if (surface === 'mini' && walletSurface(origin) === 'mini') {
    // Navigation can replace the launch fragment before the lazy SDK loads.
    // Without a platform, do not let it mistake a WebView for standalone Chrome.
    return {returnStrategy:platform === 'unknown' ? 'tg://resolve' : 'back',twaReturnUrl:'https://t.me/A9_TonBot'};
  }
  if (surface === 'web' && walletSurface(origin) === 'web') return {returnStrategy:'back'};
  // Local previews have no redirect target. The client independently denies login.
  return {returnStrategy:'none'};
}

export function manualSafariReturn(surface, ua) {
  return surface === 'web' && /iPhone/i.test(ua) && /Version\/\S+.*Safari\//i.test(ua)
    && !/(CriOS|FxiOS|EdgiOS|OPiOS|Telegram|GSA)\//i.test(ua);
}
