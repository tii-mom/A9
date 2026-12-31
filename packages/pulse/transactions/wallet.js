import {TonConnect, TonConnectUI, getTmaPlatform} from '@tonconnect/ui';
import {walletReturn, walletSurface} from './return-policy.js';

// Created only on a deliberate sign-in click. Never restore credentials from storage.
// An older open tab can request this module for the first time after an
// update. Its one-argument call can resume only on the exact official origin.
export function walletProvider(onChange, surface = walletSurface(location.origin)) {
  const cache = new Map();
  const storage = {
    async setItem(key,value) { cache.set(key,value); },
    async getItem(key) { return cache.get(key) ?? null; },
    async removeItem(key) { cache.delete(key); },
  };
  const analytics = {mode:'off'};
  const connector = new TonConnect({manifestUrl:location.origin+'/tonconnect-manifest.json',storage,analytics});
  const actions = () => walletReturn(surface,location,surface === 'mini' ? getTmaPlatform() : undefined);
  const ui = new TonConnectUI({connector,restoreConnection:false,analytics,actionsConfiguration:actions()});
  ui.onStatusChange(wallet => onChange(wallet?.account));
  // A click opens the picker while the server issues the single-use proof.
  // No wallet link can carry a missing proof while the SDK is in loading state.
  let selection, closing;
  return {
    begin() {
      if (ui.connected || selection) return;
      ui.uiOptions = {actionsConfiguration:actions()};
      ui.setConnectRequestParameters({state:'loading'});
      const attempt = selection = {controller:new AbortController()};
      const open = () => {
        const {signal} = attempt.controller;
        if (signal.aborted) throw new Error('Wallet connection cancelled');
        return ui.connectWallet({signal});
      };
      attempt.result = (closing ? closing.then(open) : open()).catch(error=>{
        attempt.controller.abort();
        throw error;
      });
      // The picker may close before the challenge request completes.
      attempt.result.catch(()=>{ /* awaited by connect, or dismissed on API error */ });
    },
    cancel() {
      const attempt = selection;
      selection = undefined;
      if (attempt) {
        attempt.controller.abort();
        ui.closeModal('action-cancelled');
        // The pinned picker schedules close with setTimeout(0). An immediate
        // retry must subscribe after it, even if the directory is cached.
        closing = new Promise(resolve=>setTimeout(resolve,0));
      }
    },
    async connect(payload) {
      const attempt = selection;
      if (attempt) {
        if (!attempt.controller.signal.aborted) ui.setConnectRequestParameters({state:'ready',value:{tonProof:payload}});
        try { return await attempt.result; }
        finally { if (selection === attempt) selection = undefined; }
      }
      if (ui.connected) await ui.disconnect();
      ui.uiOptions = {actionsConfiguration:actions()};
      ui.setConnectRequestParameters(payload ? {state:'ready',value:{tonProof:payload}} : undefined);
      return ui.connectWallet();
    },
    current:()=>ui.account,
    send:transaction=>ui.sendTransaction(transaction,actions()),
    async disconnect() {
      try { if (ui.connected) await ui.disconnect(); }
      finally { cache.clear(); }
    },
  };
}
