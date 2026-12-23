import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { ensureRunner, deliveryStream } from './controller.mjs';
import { bridge } from './d1-bridge.mjs';
import { PRODUCTION, DATABASE_ID } from './production.mjs';
import { bootstrap, checkNetwork, mainnetOutbound, requireCursors, scanEpoch, verifyLedger } from './mainnet-guard.mjs';

export class Ledger extends WorkerEntrypoint {
  fetch(request) {
    if (this.ctx.props.mode !== this.env.RUNNER_MODE || this.env.LEDGER_ID !== DATABASE_ID
        || this.env.A9_NETWORK !== 'mainnet') return new Response(null,{status:403});
    return bridge(request,this.env.DB,this.ctx.props.mode,'mainnet', () => {
      // No bot credentials or user-controlled alert text in the signing container.
      this.ctx.waitUntil(this.env.FUNDING_ALERT.check().catch(()=>console.error('REFUND_ALERT_RECHECK_REQUIRED')));
    });
  }
}
export class Mainnet extends WorkerEntrypoint {
  fetch(request) {
    if (this.env.OPS_CONFIRM_MAINNET==='YES' && deliveryStream(request,this.env,'https://toncenter.com'))
      return fetch(request,{redirect:'error'});
    return mainnetOutbound(request,this.env.OPS_CONFIRM_MAINNET === 'YES' ? this.env.RUNNER_MODE : 'off');
  }
}
export class Runner extends DurableObject {
  ensure() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const {env,ctx} = this;
      if (env.RUNNER_MODE === 'off') return ensureRunner(ctx,env,PRODUCTION);
      try {
        if (env.RUNNER_MODE === 'bootstrap') {
          if (ctx.container.running) throw Error('RUNNER_ACTIVE');
          const epoch = scanEpoch(env);
          const pinned = await ctx.storage.get('scanEpoch');
          if (pinned !== undefined) {
            if (pinned !== epoch) throw Error('EPOCH_CHANGED');
            await requireCursors(env.DB);
            return 'initialized';
          }
          await bootstrap(env);
          await ctx.storage.put('scanEpoch',epoch);
          return 'initialized';
        }
        await verifyLedger(env);
        if (env.RUNNER_MODE === 'live') {
          if (await ctx.storage.get('scanEpoch') !== scanEpoch(env) || env.BOOTSTRAP_CONFIRM
              || env.RUNNER_CONFIRM !== PRODUCTION.A9_RUNNER_ID || env.OPS_CONFIRM_MAINNET !== 'YES')
            throw Error('LIVE_CUTOVER_NOT_CONFIRMED');
          if (!ctx.container.running) {
            await requireCursors(env.DB);
            await checkNetwork(env);
          }
        }
        return await ensureRunner(ctx,env,PRODUCTION);
      } catch {
        if (ctx.container.running) ctx.container.signal(15);
        throw Error('MAINNET_RUNNER_GUARD_REJECTED');
      }
    });
  }
}
export default {
  async scheduled(_event,env) {
    const id = env.RUNNER.idFromName(PRODUCTION.A9_RUNNER_ID);
    console.log('runner',await env.RUNNER.get(id).ensure());
  },
  fetch() { return new Response(null,{status:404}); },
};
