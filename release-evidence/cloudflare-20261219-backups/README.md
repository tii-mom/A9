# Cloudflare 旧 A9 D1 B1–B4 只读备份脱敏回执（2026-12-19）

本目录仅存放**脱敏备份元数据回执**，不含任何 SQL 备份文件、业务数据行、钱包地址、邮箱、OAuth Token 或凭据。

- 原始加密/受控备份目录（仓库外）：`$HOME/Library/Application Support/A9/backups/20261219/`（目录 `0700`、文件 `0600`）
- 备份工具：Wrangler `4.174.0`（OAuth 只读导出 `wrangler d1 export --remote`）+ SQLite `3.51.0` 隔离还原
- 备份结果：**`39 / 39` 成功，`0` 失败，`39 / 39` `PRAGMA integrity_check = ok`**
- 总导出 SQL 体积：**`75,060,131` 字节（约 `71.6 MiB`）**
- 保护排除：新生产 D1 `a9-v175-prod-ledger`（UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0`）**未导出、未修改**
- 删除状态：**本备份批次未删除任何 Cloudflare 资源（备份 ≠ 删除）**；后续独立 C0 批已按授权删除 20 项，见 `c0-cleanup-summary-redacted.json`

## 分批汇总

| 批次 | 库数 | 成功 | 失败 | 导出体积 (B) | `reconcile` OK | `reconcile` ISSUES | 旧 schema 不适用 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **B1** | 11 | 11 | 0 | 72,031,088 | 0 | 5 | 6 |
| **B2** | 3 | 3 | 0 | 177,077 | 2 | 1 | 0 |
| **B3** | 9 | 9 | 0 | 614,192 | 7 | 2 | 0 |
| **B4** | 16 | 16 | 0 | 2,237,774 | 2 | 3 | 11 |
| **合计** | **39** | **39** | **0** | **75,060,131** | **11** | **11** | **17** |

## 重点风险提示（清理前必看）

1. **B4 中原本拟列入 C0 的 3 个库非空且检出 `reconcile=ISSUES`**：
   - `a9-v17-testnet-candidate`：`COMPLETED=10, PENDING_PAYMENT=1, REFUNDED=2, ANOMALY=3, REFUND=1`；**在确认属历史测试网数据且无未结责任前，暂缓列入 C0 清理！**
   - `a9-order-t15-2081e5a`、`a9-order-t21-6d398e2`：各含 1 笔 `COMPLETED` 订单，需一并确认后决定是否清理。
2. **B1 中 `a9mini-v17-candidate`（30.8 MB）与 `a9-testnet-v13`（38.5 MB）** 为体量最大的两个历史库，均含未结或历史异常记录；停旧入口前须另做最终一致性快照。
3. **B2/B3 中 3 个 57,955 B 空业务库（`a9mini-v15-prod`、`a9-isolated-c3f6381`、`a9-verify-fbfeb35`）**：订单/入账/出账均全 0，仅因旧迁移版本 schema 缺列触发 `reconcile=ISSUES`。
4. **CD-01 域名绑定**：浏览器面板未登录 Cloudflare，仍需用户在登录后只读核对 `a9.lat` / `www.a9.lat` 的实时 Routes 与 Custom Domains（严禁删除 `fuse-protocol`）。

## 校验

- `backup-summary-redacted.json` 哈希见同目录 `SHA256SUMS`。
- 完整逐库 `d1.sql` 与 `restore.sqlite` 哈希见仓库外受控目录 `backup-receipt.json`（`0600`）。
