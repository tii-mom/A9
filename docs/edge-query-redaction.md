# A9 Edge 查询串脱敏变更单

**状态为本地建议，尚未切流。** 仅针对 `a9-v175-prod-edge` 的调用日志与追踪。API Worker 和 Pages 的配置各自独立。

## 唯一配置差异

仓库未跟踪 Edge 的发布模板。V5.1 本地归档为 `output/flagship-v5/release/edge-mini/edge.toml`。制作新候选时先核对现役版本，将其配置复制到独立发布目录，再在副本中应用下面的补丁。不要改归档，也不要将 `output/` 纳入版本控制。

```diff
--- a/edge.toml
+++ b/edge.toml
@@ -5,5 +5,6 @@
 preview_urls = false
 [observability]
 enabled = true
+redact_query_string = true
 [triggers]
 crons = []
```

归档发布工具 `change.py:140–143` 和 `frontend.py:58–60` 校验配置与前版逐字节相同。未来发布应单独核准上面这一行，验证候选配置等于现役配置加这一行，保留其余差异检查。不要直接复跑旧工具或取消校验。单独发布脱敏变更时保持 Worker 代码、两端 Pages 版本、绑定、调用日志及采样设置不变。不得增删 Route、DNS 或定时任务。上线确认后，后续模板需继承已脱敏配置。

依据 [Cloudflare Workers Logs 配置说明](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)，该项在记录请求 URL 时移除查询串。请求本身、应用路由和缓存键应保持不变。不要清空 `url.search`。原有日志、业务代码主动打印的内容和第三方日志仍需分别管理。排查版本问题时改用发布清单和文件摘要。

## 独立获批切换后的验收

1. 切换前记录当时生效的 Edge 版本、配置、两端 Pages 版本及文件摘要。单独切换 Edge 后等至少 20 秒，回读确认 `observability.redact_query_string=true`，其他字段和两端版本未变。
2. 对 `a9.lat` 和 `app.a9.lat` 连续做两轮只读检查。首页、条款、隐私、绿皮书、钱包清单、品牌标志均为 200，摘要与各自归档一致。标志缓存 300 秒。每端按发布清单取 19 个精确 `?v=<版本>` URL，检查 200、SHA-256 和 `public, max-age=31536000, immutable`。无版本、错版本及多带一项参数均不得命中一年缓存。
3. 仅用虚构参数做匿名 GET。两端 HTTP 转 HTTPS 应保留原路径、语言、主题和测试查询串。Web 的 `/team?lang=en&ref=TEST01` 应到 `/?lang=en#/team?ref=TEST01`。Mini 首页带 `?startapp=invite_TEST01` 应完整透传。浏览器中的片段由客户端处理，不能凭 Edge 日志验证片段。不要连接钱包、提交归因或助力。
4. 以合成标记请求一条已知静态路径。按时间、路径及请求追踪编号定位同一次 Edge 调用，先确认采到了记录，再确认请求 URL 无查询串。若已启用追踪，也检查追踪 URL。只保留通过与否，不导出原始日志。无权限、无样本均标记为未验证。

## 回滚

如果版本、哈希、缓存、跳转或日志验收异常，停止后续切换。按已批准的发布回滚流程将流量恢复至本次切换前记录的 Edge 版本，并核对配置。若可观测性设置独立保留，按切换前快照恢复该字段并重新回读。不要回退 API 或 Pages。等待传播后重复两轮正式域名验证。配置回到关闭状态时查询串可能再次进入日志，应记录风险。
