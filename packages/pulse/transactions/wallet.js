import {TonConnect, TonConnectUI, getTmaPlatform} from '@tonconnect/ui';
import {walletReturn} from './return-policy.js';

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
  const actions = () => walletReturn(__A9_SURFACE__,location,__A9_SURFACE__ === 'mini' ? getTmaPlatform() : undefined);
  const ui = new TonConnectUI({connector,restoreConnection:false,analytics,actionsConfiguration:actions()});
  ui.onStatusChange(wallet => onChange(wallet?.account));
  return {
    async connect(payload) {
      if (ui.connected) await ui.disconnect();
      ui.uiOptions = {actionsConfiguration:actions()};
      ui.setConnectRequestParameters({state:'ready',value:{tonProof:payload}});
      return ui.connectWallet();
    },
    current:()=>ui.account,
    send:transaction=>ui.sendTransaction(transaction,actions()),
    async disconnect() { if (ui.connected) await ui.disconnect(); cache.clear(); },
  };
}
