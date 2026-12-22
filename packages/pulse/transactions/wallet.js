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
  // A click opens the picker while the server issues the single-use proof.
  // No wallet link can carry a missing proof while the SDK is in loading state.
  let selection;
  return {
    begin() {
      if (ui.connected) return;
      ui.uiOptions = {actionsConfiguration:actions()};
      ui.setConnectRequestParameters({state:'loading'});
      const attempt = selection = {};
      attempt.result = ui.connectWallet().catch(error=>{
        attempt.cancelled = true;
        throw error;
      });
      // The picker may close before the challenge request completes.
      attempt.result.catch(()=>{ /* awaited by connect, or dismissed on API error */ });
    },
    cancel() {
      if (selection) ui.closeModal('action-cancelled');
      selection = undefined;
    },
    async connect(payload) {
      const attempt = selection;
      selection = undefined;
      if (attempt) {
        if (!attempt.cancelled) ui.setConnectRequestParameters({state:'ready',value:{tonProof:payload}});
        return attempt.result;
      }
      if (ui.connected) await ui.disconnect();
      ui.uiOptions = {actionsConfiguration:actions()};
      ui.setConnectRequestParameters(payload ? {state:'ready',value:{tonProof:payload}} : undefined);
      return ui.connectWallet();
    },
    current:()=>ui.account,
    send:transaction=>ui.sendTransaction(transaction,actions()),
    async disconnect() { if (ui.connected) await ui.disconnect(); cache.clear(); },
  };
}
