# F-05 官方代币图标统一后的可复验制品清单（2026-12-19）

唯一正式母版：`/Users/yu1/Downloads/9_liquid.png`（`360×360` RGB PNG，`94,023` B，SHA-256 `c6a51da7e67558ae57d44c3e6b655bcedae44645952efdd197441f006b16aa1b`）。
全部派生图标均采用 Lanczos 高质量重采样，**保留绿色数字 9、黑色背景、原始造型与比例，无透明背景、无重新设计、无调色**。

`packages/protocol/a9.json`（metadata URI `https://app.a9.lat/a9.json`、image URL `https://app.a9.lat/assets/token/a9-token-2048.png` 及 `social` 字段）与主网计划（`planHash=a62241c69e5178179ce3d2e0e42681880e5afb7127aada2fd49950138b4edab3`）均**未改动**。

## 统一后图标哈希

| 文件 | 尺寸 / 模式 | 大小 (B) | SHA-256 |
|---|---|---:|---|
| `packages/protocol/assets/token/a9-token-2048.png` | `2048×2048` RGB | `562,739` | `88e69848d0fd001bfd0575b127ce8a16f833de5c6e246ad262ab66b66e6f0eb4` |
| `packages/pulse/icon.png` | `512×512` RGB | `129,890` | `9b92395585b747e1a76d772bddd595673c57f048067d5b38bdfb16801930c1af` |
| `packages/pulse/pwa/512.png` | `512×512` RGB | `129,890` | `9b92395585b747e1a76d772bddd595673c57f048067d5b38bdfb16801930c1af` |
| `packages/pulse/pwa/192.png` | `192×192` RGB | `32,164` | `86f57822098c8b58d28bbb0d3b83f696fa4965478a24b115275f76aac0bfb597` |
| `packages/pulse/pwa/apple-touch-icon.png` | `180×180` RGB | `29,111` | `c364149477e2ff3c2b47ff5bc554b4d523cc06af675e6ae068f045f9c58202ef` |
| `packages/pulse/pwa/maskable.png` | `512×512` RGB（80% 居中安全边距） | `108,373` | `67725d0ba7016da5583f451c461cbb6ec624b56b7668a817ca15e2fe06e8e7b6` |
| `packages/pulse/favicon.ico` | ICO（16/32/48/64） | `11,269` | `9a459ab22390bd13b2c862a34a2ea0cd55d742b671ff4677bd634856ec8e5548` |

## 五个发布制品新清单（均已通过 `verify-release.mjs`）

| 制品 | kind | version | treeSha256 | 文件数 |
|---|---|---|---|---:|
| 只读官网 | `readonly-web` | `e41cc4821ca10fac` | `e41cc4821ca10fac2ac8cb441d413d97c80669015980005391c25101474bc8b9` | 52 |
| 只读 mini | `readonly-mini` | `debe4dcefdc15a49` | `debe4dcefdc15a49b9e86941715711d544b7f2c1460a9fbfa82a44a389670ba9` | 53 |
| 只读测试网 mini | `readonly-testnet` | `2d0e9891db1fa5c3` | `2d0e9891db1fa5c37b41e3521a8e33c0bdab838b5257412af1521581a5725175` | 45 |
| 交易网页 | `transactions-web` | `ad5798cd91abf7d9` | `ad5798cd91abf7d9f6d9c728f241df3acba30e8b81c353bf0698408dcc1fce4e` | 54 |
| 交易 mini | `transactions-mini` | `b6994cedf5f6ab8c` | `b6994cedf5f6ab8c9d02f5371319c336199c02a53d63e4618f48b259ee7fee93` | 54 |

> 本目录不覆盖旧 `release-evidence/v175-20261219-r3/` 历史证据。线上资源替换须在获得对应 Cloudflare 授权后执行；Telegram 官方频道链接待业主提供后再更新 `a9.json` 的 `social` 字段。
