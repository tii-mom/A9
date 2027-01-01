import {ledgerPath} from './ledger-path.js';
import {element as el} from './workbench.js';

// The module can be shared across visits. Its pending ledger page belongs
// only to this mount and is consumed once by the normal wallet-checked reader.
export function mountLedger(host,t,client,wallet,current,masked,views,read,refreshGifts) {
  let ledger,firstPage,loading,failed;
  const mount=()=>views.ledger(host,client,wallet,current,masked,firstPage);
  if (views) ledger=mount();
  const status=()=>{
    if (!failed) return el('p','loading-sheen',t('正在查询…','Loading…'));
    const retry=el('button','btn',t('加载失败，点击重试','Could not load. Retry'));
    retry.type='button';
    retry.onclick=()=>{
      if (retry.isConnected && current()) void request().catch(()=>{});
    };
    return retry;
  };
  function request() {
    if (views) return views;
    if (loading) return loading;
    failed=false;
    const pending=status();
    host.replaceChildren(host.querySelector('h2'),pending);
    loading=read().then(module=>{
      if (!current()) return;
      pending.remove();
      views=module;
      ledger=mount();
      firstPage=undefined;
      ledger.reset();
      refreshGifts();
      return views;
    },error=>{
      if (current()) {
        failed=true;
        pending.replaceWith(status());
        refreshGifts();
      }
      throw error;
    }).finally(()=>{loading=undefined;});
    return loading;
  }
  function reset() {
    if (ledger) return ledger.reset();
    firstPage=client.get(ledgerPath()).catch(()=>null);
    void request().catch(()=>{});
  }
  return {
    reset,views:request,
    paint(){ledger?.paint();},
    resume(){if(ledger)ledger.resume();else reset();},
    gifts({slot,...data}) {
      if (!views) slot.replaceChildren(status());
      else views.renderGifts({slot,...data});
    }
  };
}
