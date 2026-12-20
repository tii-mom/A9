import { WorkerEntrypoint } from 'cloudflare:workers';
import { checkPendingRefundFunding } from './cf-worker.mjs';
export { default } from './cf-worker.mjs';

// Private service binding only. Re-read the committed D1 heartbeat, never accept an address or message.
export class FundingAlert extends WorkerEntrypoint {
  async check() {
    await checkPendingRefundFunding(this.env);
  }
}
