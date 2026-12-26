// SDK double for the reserved .invalid QA build. No bridge, storage or signer.
// Only the local test harness can answer the synthetic account challenge.
export const getTmaPlatform=()=> 'ios';
export class TonConnect {
  constructor({manifestUrl}) { this.manifestUrl=manifestUrl; }
}
export class TonConnectUI {
  constructor({connector}) { this.connector=connector; }
  onStatusChange(fn) { this.changed=fn; }
  get connected() { return Boolean(this.account); }
  connectWallet() {
    return new Promise((resolve,reject)=>{ this.pending={resolve,reject}; });
  }
  closeModal() {
    this.pending?.reject(Error('cancelled'));
    this.pending=null;
  }
  async disconnect() {
    this.account=undefined;
    this.changed(undefined);
  }
  setConnectRequestParameters({state,value}) {
    if(state!=='ready' || !this.pending) return;
    const attempt=this.pending;
    this.pending=null;
    this.approve(value.tonProof).then(attempt.resolve,attempt.reject);
  }
  async approve(payload) {
    if(!['https://web.qa.invalid','https://mini.qa.invalid'].includes(location.origin) ||
       this.connector.manifestUrl!==location.origin+'/tonconnect-manifest.json' ||
       this.uiOptions.actionsConfiguration.returnStrategy!=='back') throw Error('QA origin');
    const manifest=await fetch(this.connector.manifestUrl,{cache:'no-store',redirect:'error'}).then(r=>r.json());
    if(manifest.url!==location.origin || manifest.iconUrl!==location.origin+'/icon.png') throw Error('QA manifest');
    const icon=new Image();
    icon.src=manifest.iconUrl;
    await icon.decode();
    const result=await globalThis.qaSimulateConnect(payload);
    this.account=result.account;
    this.changed(this.account);
    return result;
  }
}
