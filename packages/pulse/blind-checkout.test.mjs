import {upgradeVault} from '../../backend/db/drafts/direct-upgrade.mjs';
import {isolatedCheckout} from '../../backend/tests/helpers/checkout-worker.mjs';
import {guardedCheckout} from '../../backend/tests/helpers/direct-checkout.mjs';
import {registerCheckoutSuite} from './transactions-checkout.fixture.mjs';

// This test can run longer than one public chain freshness window.
const options={simulatedBlockTime:()=>Math.floor(Date.now()/1000),chestRewardVersion:'blind-box-v3'};
registerCheckoutSuite({blind:true,directSuite:false,checkout:async t=>{
  const api=await isolatedCheckout(t,options);
  await upgradeVault(api.DB);
  api.env.A9_ORDINARY_ORDER_GUARD='1';
  return api;
}});
registerCheckoutSuite({blind:true,directSuite:true,checkout:async t=>{
  const api=await guardedCheckout(t,false,false,true,options);
  api.env.A9_ORDINARY_ORDER_GUARD='1';
  return api;
}});
