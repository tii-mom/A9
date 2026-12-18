# A9 v17.5 独立数据库

新环境只使用一份首迁移 `0001_a9_v175_bootstrap.sql`。它按顺序包含 `db/baseline.sql` 的 78 张表、115 个索引、14 个触发器，以及 `db/seed.sql` 的 31 条业务配置。不会导入旧订单、账户或旧迁移记录。

## 在仓库根目录运行

```sh
node backend/db/init-local.mjs --out output/new.sqlite
node backend/db/check-schema.mjs --db output/new.sqlite --drill
node backend/db/init-local.mjs --prepare
```

- `--out` 要求路径尚不存在，一次事务完成初始化并记录首迁移。重复启动直接打开原库。不要用初始化命令覆盖现有文件。
- `--db` 只读比对 207 个业务对象。它单独核对 `d1_migrations`、四类业务种子的键和外键完整性，允许业务正常调整额度。删除任一种子再补无关记录仍会失败。完整结构校验针对本地独立库。D1 导出若含平台附加对象，先逐项辨明来源。
- `--drill` 在内存验证 SQL 结构、备份还原和抽样记录。实际账本备份与还原请用 `operations/backup.mjs` 和 `operations/restore.mjs`，再做逐笔对账。
- `--prepare` 只在忽略目录 `backend/db/release/` 生成首迁移。同名内容相同可重复，内容有差异则停止。单独执行结构和种子 SQL 缺少 Wrangler 迁移记录，无法通过 v17.5 就绪检查。

## 生产及未来升级

生产配置来自 `backend/wrangler.toml` 的私有副本 `backend/wrangler.production.toml`。Worker、D1 名称和 ID、合约与钱包地址都必须按批准值核对。生产 D1 绑定 `DB` 使用 `migrations_dir = "db/release"`。未获得单独批准时，只在本地生成和校验文件。

`backend/migrations/0001..0046` 仅作生成基线和结构对照的历史来源。生产首迁移一经采用，保留其原文和哈希。后续升级先新增独立序号的迁移文件，再同步更新生成器、迁移记录清单、就绪检查、结构对照和升级还原测试。当前版本只承认这一份首迁移，遇到未知版本会拒绝就绪。

## 校验生成物

```sh
node backend/db/build-baseline.mjs --check
node backend/db/build-seed.mjs --check
node --test backend/tests/baseline-schema.test.mjs backend/tests/seed-schema.test.mjs backend/tests/release-safety.test.mjs
```

基线使用 `IF NOT EXISTS`，种子使用 `INSERT OR IGNORE`。重复执行这些语句会保留已有数据及调整后的额度，也无法自动修复损坏结构。四类必需配置包括预算桶 6 条、卡池 6 条、推广额度 18 条和透明度批次 1 条。
