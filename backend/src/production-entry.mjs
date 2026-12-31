import { WorkerEntrypoint } from 'cloudflare:workers';
import api, { checkPendingRefundFunding } from './cf-worker.mjs';
export { default } from './cf-worker.mjs';

// Private service binding only. Re-read the committed D1 heartbeat, never accept an address or message.
export class FundingAlert extends WorkerEntrypoint {
  async check() {
    await checkPendingRefundFunding(this.env);
  }
}

// Private A9-to-T9 binding. No public handler, bot secret export or event write.
import {t9Identity} from './t9-identity.mjs'
import {activitySource} from './t9-activity.mjs'
import {starterPort} from './t9-consent.mjs'
export class T9Authority extends WorkerEntrypoint {
  paired(user,ref){return starterPort(this.env).paired(user,ref)}
  reward(user,ref,path,body){return starterPort(this.env).reward(user,ref,path,body)}
  verify(raw){return t9Identity(this.env).verify(raw)}
  current(){
    const configuration=async()=>{
      const response=await api.fetch(new Request('https://api.a9.lat/api/config?fresh=1',
        {headers:{origin:'https://a9.lat'},redirect:'error',credentials:'omit'}),this.env,this.ctx)
      if(!response.ok)throw Error('CONFIG_UNAVAILABLE')
      const body=await response.json()
      if(!body.ok)throw Error('CONFIG_UNAVAILABLE')
      return body.data
    }
    return activitySource({db:this.env.DB,configuration}).current()
  }
  member(uid,round){
    return activitySource({db:this.env.DB,configuration:()=>null}).member(uid,round)
  }
}
