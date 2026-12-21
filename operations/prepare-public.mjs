// Local only. Never turn a generated configuration into an authorization to launch.
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildProductionDraft} from './lib/production-env.mjs';
import {REQUIRED_PRODUCTION_SECRET_NAMES, REQUIRED_GATE_OFF} from './lib/config.mjs';
import {PRODUCTION as profile, DATABASE_ID} from '../runner/containers/production.mjs';

const root = resolve(import.meta.dirname,'..');
const read = name => readFileSync(join(root,name),'utf8');
export function preparePublic() {
  const cfg = JSON.parse(read('operations/config/mainnet.json'));
  const rolesConfig = JSON.parse(read('operations/config/mainnet.roles.v175.json'));
  const draft = buildProductionDraft({templateText:read('backend/wrangler.toml'), rolesConfig,
    stage:'public', d1Id:DATABASE_ID, jettonMaster:profile.A9_JETTON_MASTER_ADDRESS,
    roundController:profile.A9_ROUND_CONTROLLER_ADDRESS});
  if (!draft.ok || draft.draftOnly || !draft.toml) throw Error('PUBLIC_DRAFT_INVALID');
  const block = draft.toml.split('[env.production.vars]')[1].split('[env.candidate')[0];
  const vars = Object.fromEntries([...block.matchAll(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/gm)].map(([,k,v])=>[k,v]));
  for (const [key,value] of Object.entries(profile)) {
    if (key in vars && vars[key] !== value) throw Error('PROFILE_MISMATCH_' + key);
  }
  if (cfg.roles.teamWallet.address !== profile.A9_INTERNAL_TOPUP_SENDERS
      || cfg.roles.presaleHotWallet.address !== profile.A9_PRESALE_HOT_WALLET_ADDRESS
      || cfg.inventory.lowInventoryA9Raw !== vars.A9_PRESALE_ALERT_A9_RAW
      || cfg.inventory.hardStopA9Raw !== vars.A9_HARD_STOP_A9_RAW) throw Error('PUBLIC_ROLES_OR_LIMITS_CHANGED');
  cfg.gates = {liveFundsEnabled:true, A9_PILOT_MODE:'public', A9_PILOT_ALLOWLIST_WALLETS:'',
    A9_BRONZE_LAUNCH_ONLY:'0', A9_REQUIRE_RUNNER_HEARTBEAT:'1',
    ...Object.fromEntries(REQUIRED_GATE_OFF.map(key=>[key,'1']))};
  cfg.launch = {stage:'public', approvalRef:'', requiredSecrets:[...REQUIRED_PRODUCTION_SECRET_NAMES,'TONCENTER_API_KEY','A9_OFFICIAL_CHANNEL_ID']};
  cfg._note = '本地 public 候选配置。实际授权后填写 approvalRef 方可通过正式发布预检。';
  return {toml:draft.toml, cfg, vars};
}
if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const {toml,cfg} = preparePublic();
  const files = [[join(root,'backend/wrangler.public.toml'),toml],
    [join(root,'operations/config/mainnet.public.json'),JSON.stringify(cfg,null,2)+'\n']];
  if (files.some(([file,body])=>existsSync(file) && readFileSync(file,'utf8')!==body)) throw Error('REFUSE_TO_OVERWRITE');
  for (const [file,body] of files) if (!existsSync(file)) writeFileSync(file,body,{flag:'wx',mode:0o600});
  console.log('Local public candidate only. Owner release approval pending.');
}
