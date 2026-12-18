import {TonConnect, TonConnectUI} from '@tonconnect/ui';

// Created only on a deliberate sign-in click. Never restore credentials from storage.
export function walletProvider(onChange) {
  const cache = new Map();
  const storage = {
    async setItem(key,value) { cache.set(key,value); },
    async getItem(key) { return cache.get(key) ?? null; },
    async removeItem(key) { cache.delete(key); },
  };
  const analytics = {mode:'off'};
  const connector = new TonConnect({manifestUrl:location.origin+'/tonconnect-manifest.json',storage,analytics});
  const ui = new TonConnectUI({connector,restoreConnection:false,analytics});
  ui.onStatusChange(wallet => onChange(wallet?.account));
  return {
    async connect(payload) {
      if (ui.connected) await ui.disconnect();
      ui.setConnectRequestParameters({state:'ready',value:{tonProof:payload}});
      return ui.connectWallet();
    },
    current:()=>ui.account,
    send:transaction=>ui.sendTransaction(transaction),
    async disconnect() { if (ui.connected) await ui.disconnect(); cache.clear(); },
  };
}
