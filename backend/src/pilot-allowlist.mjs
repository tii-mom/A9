// A9 — 灰度白名单解析（单一实现，供路由鉴权与部署配置校验共用）。
//
// 约定：
// - 配置项统一为 `A9_PILOT_ALLOWLIST_WALLETS`，逗号分隔；
// - 允许前后空白与尾随逗号，空项直接忽略；
// - 每个非空条目必须是可解析的 TON 地址，friendly(bounceable / non-bounceable / testOnly)
//   与 raw 形式都会归一到 `wc:hex64` 后比较，因此同一钱包的不同写法等价；
// - 非空但无法解析的条目视为配置错误：运行期 fail-closed（拒绝全部写操作），
//   部署校验期直接报错（不暴露名单内容，只报条目序号）。
import { addressKey, parseTonAddress } from './ton-address.mjs';

export const PILOT_ALLOWLIST_VAR = 'A9_PILOT_ALLOWLIST_WALLETS';

/** 解析白名单原始配置，返回 { entries, keys, invalid }。invalid 只记录条目序号，避免回显地址。 */
export function parsePilotAllowlist(raw) {
  const entries = String(raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const keys = new Set();
  const invalid = [];
  entries.forEach((entry, index) => {
    if (!parseTonAddress(entry)) {
      invalid.push(index + 1);
      return;
    }
    keys.add(addressKey(entry));
  });
  return { entries, keys, invalid };
}

/**
 * 判定某个已规范化账户键是否被放行。
 * reason 仅用于服务端日志与测试断言，绝不原样返回给客户端。
 */
export function pilotDecision(env = {}, walletKey = '') {
  const mode = String(env.A9_PILOT_MODE ?? '').trim().toLowerCase();
  if (mode === 'public') return { allowed: true, reason: 'public' };
  if (mode !== 'allowlist') return { allowed: false, reason: 'mode_not_allowlist' };
  const { keys, invalid } = parsePilotAllowlist(env[PILOT_ALLOWLIST_VAR]);
  // 配置写错时不能因为「恰好命中前面的条目」而放行，整体失败关闭。
  if (invalid.length > 0) return { allowed: false, reason: 'allowlist_invalid' };
  if (keys.size === 0) return { allowed: false, reason: 'allowlist_empty' };
  const key = addressKey(walletKey);
  if (!key) return { allowed: false, reason: 'wallet_missing' };
  return keys.has(key) ? { allowed: true, reason: 'allowlisted' } : { allowed: false, reason: 'wallet_not_allowlisted' };
}

/** 部署配置校验用：返回错误码与条目序号，不回显地址内容。 */
export function validatePilotAllowlistConfig(env = {}) {
  const mode = String(env.A9_PILOT_MODE ?? '').trim().toLowerCase();
  if (mode !== 'allowlist') return { ok: true, code: null, invalid: [] };
  const { invalid } = parsePilotAllowlist(env[PILOT_ALLOWLIST_VAR]);
  if (invalid.length === 0) return { ok: true, code: null, invalid: [] };
  return {
    ok: false,
    code: 'PILOT_ALLOWLIST_INVALID',
    invalid,
    message: `${PILOT_ALLOWLIST_VAR} has ${invalid.length} unparseable entr${invalid.length === 1 ? 'y' : 'ies'} at position ${invalid.join(',')}`,
  };
}
