import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { bridge } from './d1-bridge.mjs';
import { ensureRunner, deliveryStream } from './controller.mjs';

export class Ledger extends WorkerEntrypoint {
  fetch(request) {
    if (this.ctx.props.mode !== this.env.RUNNER_MODE) return new Response(null,{status:403});
    return bridge(request,this.env.DB,this.ctx.props.mode);
  }
}
export class Testnet extends WorkerEntrypoint {
  async fetch(request) {
    if (deliveryStream(request,this.env,'https://testnet.toncenter.com'))
      return fetch(request,{redirect:'error'});
    const url = new URL(request.url);
    if (this.env.RUNNER_MODE !== 'live' || url.origin !== 'https://testnet.toncenter.com'
        || !/^\/api\/v[23]\//.test(url.pathname) || !['GET','POST'].includes(request.method))
      return new Response(null,{status:403});
    return fetch(request,{redirect:'error'});
  }
}
export class Runner extends DurableObject {
  ensure() {
    return this.ctx.blockConcurrencyWhile(() => ensureRunner(this.ctx,this.env));
  }
}
export default {
  async scheduled(_event, env) {
    const id = env.RUNNER.idFromName('a9-v175-testnet-staging-runner');
    await env.RUNNER.get(id).ensure();
  },
  fetch() { return new Response(null,{status:404}); },
};
