# A9 Contracts

## 当前候选：v17.5（E1 入金确认恢复版）

- 源码与说明：`v17.5/`（`README.md`、`INTEGRATION.md`、`HANDOFF.md`、`contracts/`、`tests/`、`research/`、`verify.sh`、`artifacts.sha256`、`build/`）。
- 版本：JettonMaster 16.3.0 / JettonWallet 16.3.0 / RoundController 17.5.0 / StakeTicket 17.5.0。
- 工具链：Acton 1.1.0。
- 验证：

```sh
bash contracts/v17.5/verify.sh          # 隔离两次构建比对 + artifacts.sha256 + ABI/布局 + 91 项测试 + 研究对照
bash contracts/v17.5/verify.sh --long   # 追加 maturity/order/user-costs/round-growth/tails 长期场景
```

- `build/*.json` 与 `build/abi/*.json` 为可复现构建产物（`artifacts.sha256` 覆盖 8 个 JSON），供部署/后端 ABI 适配引用；`.acton/`、`gen/`、`build/cache/` 为工具中间物，不提交。
- 旧 v17.3 / v17.4 C（A9mini 中冻结）不进入本仓库；其地址、字节与部署包一律不可复用。
- 独立复审：见 `docs/40-合约v17.5升级与ABI适配要点.md` 第 4 节（报告原件在仓库外受控目录）。
