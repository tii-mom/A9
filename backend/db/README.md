# A9 backend 数据库基线（`db/`）

## 文件

| 文件 | 作用 |
|---|---|
| `db/baseline.sql` | **新库初始化入口**（生成物，勿手改）。由 `node db/build-baseline.mjs` 在内存空库顺序执行 `migrations/0001..0046` 后导出最终结构：78 张表、115 个索引、14 个触发器（共 207 个对象；无视图、无数据、无迁移过程表）。全部语句为 `IF NOT EXISTS`，对新库一次建好、对已初始化库重复执行不破坏既有结构与数据。 |
| `db/build-baseline.mjs` | 基线生成器：`node db/build-baseline.mjs` 重写 `baseline.sql`；`node db/build-baseline.mjs --check` 只校验文件是否最新（退出码 0/1）。 |
| `db/check-schema.mjs` | 结构一致性检查与备份/还原演练：`node db/check-schema.mjs [--drill] [--db path]`；也可作为 ESM 库导入（`schemaSnapshot` / `compareSnapshots` / `exportDatabaseSql` / `dumpDataSql` / `restoreSql` / `checkBaseline` / `runBackupRestoreDrill`）。 |
| `migrations/` | 保留为历史迁移与升级审计（0001..0046 原样保留，不改写旧迁移）。新库也可直接按顺序执行 0001..0046 得到与 baseline 完全一致的结构（由测试锁定）。 |

## 生产配置种子（`seed.sql`）

`db/baseline.sql` 只含结构；迁移 0001..0046 写入的 4 类固定配置行由 `db/seed.sql` 提供（`promo_budget_ledger` 6 行、`quest_card_promo_quotas` 18 行、`quest_card_batch_caps` 6 行、`quest_card_transparency_state` 1 行）。新库初始化顺序：**先执行 baseline.sql，再执行 seed.sql**。种子语句均为 `INSERT OR IGNORE`，重复执行不会覆盖运营人员调整后的行；不含用户订单/余额/身份等个人数据。生成与校验：`node db/build-seed.mjs` / `node db/build-seed.mjs --check`；测试 `tests/seed-schema.test.mjs` 锁定「baseline+seed 与完整迁移配置行一致 + 重复执行幂等」。

## 使用策略

1. **新库初始化**：本地新建 SQLite 用 `node db/init-local.mjs --out output/new.sqlite`（目标文件必须不存在；同时生成 `d1_migrations` 首条记录）；给远端 D1 准备首迁移用 `node db/init-local.mjs --prepare`，它只在 `db/release/` 生成 `0001_a9_v175_bootstrap.sql`（baseline+seed），不执行任何远端变更。也可对空 D1/SQLite 执行 `db/baseline.sql`（再加 `seed.sql`）一次；不再需要从 0001 逐条回放。
2. **已有库升级**：继续按序应用 `migrations/0047_*.sql`、`0048_*.sql` …；新增变更后运行 `node db/build-baseline.mjs` 重新生成基线（并提交新的基线文件）。
3. **幂等**：baseline 使用 `CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS`，重复执行不会删除/覆盖数据；重复启动脚本可安全重跑。测试同时锁定「空库一次成功」「重复执行不改结构、不丢数据」「已由迁移+种子数据初始化的库重跑 baseline 仍保留数据」。
4. **不含种子数据**：baseline 只导出结构。历史上由迁移写入的 4 张表种子行（`promo_budget_ledger` 6 行、`quest_card_promo_quotas` 18 行、`quest_card_batch_caps` 6 行、`quest_card_transparency_state` 1 行）不会出现在 baseline 中。若业务要求初始配额/预算桶，需在结构初始化后另行导入种子（或对空库走旧迁移链）；全量备份/还原演练已锁定这些种子行会随备份完整恢复。
5. **结构一致性检查**：`node db/check-schema.mjs` 校验 `db/baseline.sql` 与「空库顺序执行 0001..0046」的结构对象（表/列/索引/触发器/视图，排序后）完全一致，同时校验 baseline 重复执行幂等；`--db <sqlite>` 可只读比对备份库与期望结构；`--drill` 执行导出 SQL → 新库还原 → 结构一致 + 抽样数据一致。
6. **备份/还原演练**：`tests/baseline-schema.test.mjs` 锁定两条路径：完整 SQL 备份还原到空库；先执行 baseline 再灌入数据 SQL。两者均要求结构与抽样表数据（`rate_limit_counters` 计数器、`promo_balances`、`runner_leases`、`round_candles`）逐行一致。

## 上线前必须替换的占位

- `wrangler.toml` 中 `[env.production.d1_databases]` 与 `[env.candidate.d1_databases]` 的 `database_name` / `database_id` 仍是旧仓库示例占位（`a9mini-v15-prod` / `a4bb4edf-…`、`a9mini-v17-candidate` / `a408ed6c-…`）；上线前必须替换为新仓库实际创建的 D1 实例。
- `wrangler.toml` 的 Worker `name` 已改为 `a9-prod`；生产/候选的业务总闸（`A9_PRESALE_OPEN=0`、`A9_BRONZE_LAUNCH_ONLY=0`、`A9_CHEST_OPEN_ENABLED=0`、`A9_BROADCAST_ENABLED=0`、`A9_CARD_MARKET_ENABLED=0`、`A9_CARD_FUSE_ENABLED=0`、`A9_CARD_OFFICIAL_CAP_ENABLED=0`、`A9_CARD_STAKE_ENABLED=0`）保持关闭，不含真实凭据。`A9_PROTOCOL_VERSION` 默认已改为 `v17.5`；链上读取器仍需按 `src/v175/README.md` 的接入清单切换到 v17.5 的 getter 解码。
- 本目录的 workdir 内不含 `node_modules`；测试使用 `NODE_PATH=<ci-tools>/node_modules` 提供 miniflare/playwright/esbuild。

## 命令速查

```bash
node db/init-local.mjs --out output/new.sqlite  # 新建本地库（文件必须不存在）
node db/init-local.mjs --prepare                # 只生成首迁移到 db/release/（不执行远端变更）
node db/build-baseline.mjs            # 重新生成 baseline.sql
node db/build-baseline.mjs --check    # 校验 baseline.sql 是否最新
node db/check-schema.mjs              # 基线 vs 迁移结构一致 + 幂等
node db/check-schema.mjs --drill      # 追加备份 → 还原演练
node --test tests/baseline-schema.test.mjs
```
