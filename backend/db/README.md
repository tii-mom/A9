# A9 v17.5 独立数据库

新独立库按顺序执行已校验的正式 0001 至 0004。0001 为冻结历史版本，当前 baseline 已含后续增量。0005 草案仅供隔离演练，详见[切换与回滚方案](../../docs/round1-offline.md)。

## 在仓库根目录运行

```sh
node backend/db/init-local.mjs --out output/new.sqlite
node backend/db/check-schema.mjs --db output/new.sqlite --drill
node backend/db/init-local.mjs --prepare
```

- `--out` 要求路径尚不存在，一次事务完成初始化并逐项登记四份迁移。重复启动直接打开原库。不要用初始化命令覆盖现有文件。
- `--db` 只读比对 212 或 214 个业务对象。它单独核对 `d1_migrations`、四类业务种子的键和外键完整性，允许业务正常调整额度。删除任一种子再补无关记录仍会失败。完整结构校验针对本地独立库。D1 导出若含平台附加对象，先逐项辨明来源。
- `--drill` 在内存验证 SQL 结构、备份还原和抽样记录。实际账本备份与还原请用 `operations/backup.mjs` 和 `operations/restore.mjs`，再做逐笔对账。
- `--prepare` 只在忽略目录 `backend/db/release/` 生成 0001 至 0004。同名内容相同可重复，内容有差异则停止。单独执行结构和种子 SQL 缺少 Wrangler 迁移记录，无法通过 v17.5 就绪检查。

## 生产及未来升级

[秘境 V10.0 本地候选](../../docs/blind-box-v3.md)按购买时的商品编号和版本识别奖表。普通金库订单采用 [0051 金库表](../migrations/0051_presale_box_vault.sql)和 [0052 奖表行号](../migrations/0052_presale_box_reward_id.sql)，对应独立 D1 序列的 0008 和 0011。共振、跃迁及奇点三个新商品在封存时固定 `presale_box_items.reward_id`。相同 A9 金额可能对应不同卡片，履约和对账须按原商品、行号、金额一起核验。脉冲及历史订单不补写行号。未开启前不向客户端返回奖励。直购的 [0012 兼容视图](drafts/0012_direct_realms.sql)仅供[隔离演练](drafts/direct-cutover.md)。

生产配置来自 `backend/wrangler.toml` 的私有副本 `backend/wrangler.production.toml`。Worker、D1 名称和 ID、合约与钱包地址都必须按批准值核对。生产 D1 绑定 `DB` 使用 `migrations_dir = "db/release"`。未获得单独批准时，只在本地生成和校验文件。

`backend/migrations/0001..0049` 仅作生成基线和结构对照的历史来源。生产首迁移一经采用，保留其原文和哈希。后续升级先新增独立序号的迁移文件，再同步更新生成器、迁移记录清单、就绪检查、结构对照和升级还原测试。过渡版只允许四份或五份完整序列，遇到任意其他版本会拒绝就绪。

## 校验生成物

当前结构由 0001 至 0049 生成。为保留已复核的原始字节，导出文件头部的历史注释仍标记 0046，实际范围以生成器的 `FROZEN_THROUGH` 为准。工具和测试在内存中核对冻结摘要。需要单独 SQL 时，运行 `node backend/db/build-baseline.mjs` 导出 `backend/db/baseline.sql`。该文件不再随 Git 分发。`--check` 不写文件，有导出文件时还核对全部字节。发布用的 0001 仍取历史原文，不能用当前导出文件替换。

```sh
node backend/db/build-baseline.mjs --check
node backend/db/build-seed.mjs --check
node --test backend/tests/baseline-schema.test.mjs backend/tests/seed-schema.test.mjs backend/tests/release-safety.test.mjs
```

基线使用 `IF NOT EXISTS`，种子使用 `INSERT OR IGNORE`。重复执行这些语句会保留已有数据及调整后的额度，也无法自动修复损坏结构。四类必需配置包括预算桶 6 条、卡池 6 条、推广额度 18 条和透明度批次 1 条。

### 本地空库测试

原先重复维护的 `backend/schema.sql` 现在由 `freshSchema()` 按需合成。
它组合经过校验的 0001–0049 结构和固定的 `seed.sql`，并校验整份 SQL 的 SHA-256。
测试需要 0050 时仍单独追加。旧工具如需文件，在仓库根目录执行
`node backend/db/build-fresh.mjs --out backend/schema.sql`，已有文件不会被覆盖。
新建空库的结构和初始行与原文件等价。种子采用 INSERT OR IGNORE，不能用于重置已有计数。
只供本地空库使用。生产初始化、增量升级和还原仍沿用各自的发布与备份流程。
