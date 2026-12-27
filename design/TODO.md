# TODO —— 已知欠账与后续里程碑

本文件记录 **M1 交付后明确接受的欠账**，是 README「已知欠账」的详细版与唯一维护处。
每条欠账都给出「现状 / 影响 / 收敛动作 / 完成判据」，判据必须是可执行的（命令或断言），
否则不允许从本文件移除。

状态图例：`open` 未开工 · `doing` 进行中 · `blocked` 被外部依赖阻塞 · `done` 已收敛并从本文件删除

> 2026-12-23：**T2 与 T7 已收敛**（MySQL 持久化后端 + 治理版本化台账 + server 侧 Compose 部署）。
> 判据：`POBUDDY_TEST_MYSQL_URL=... pnpm test:store:mysql`、`pnpm test:governance:mysql` 全绿；
> 部署方式见 README「Docker Compose 部署（server 侧）」。

| 编号 | 欠账 | 一句话说明 | 优先级 | 来源 | 状态 |
|---|---|---|---|---|---|
| T1 | 内核 `session/event` 日志仍是第二存储 | 同一份会话内容现在存了两份，出故障时可能对不上；改成只留一份权威记录。 | P0 | 设计 §3.1「单一事实源」 | open |
| T3 | 多实例接管与分片未验证 | 目前只能单台服务器跑，多开几台会互相抢任务；做完可以多台分担，一台挂了另一台接手。 | P1 | 设计 §3.2、§5 阶段 1 | open（T2 已收敛，可直接开工） |
| T4 | Worker 连接方向与生产执行端形态 | 执行工具的程序现在只能被动等连接，放在内网就连不上；改成它主动连出来，任何网络都能接活。 | P2 | 设计 §3.3、§3.4 | open |
| T5 | 性能门槛未量化（10 万条目首屏 < 2s） | 还没人实测过「10 万条消息打开会话要多久」；做完会有一组基准数字，超标就调。 | P2 | 设计 §7 | open |
| T6 | 执行面与治理执行链路未实现 | 真正执行工具、卡住审批、存产物的那一段还没开工，属于下一阶段，这里只标明「尚未交付」。 | —— | 设计 §5 阶段 2/3 | 范围外 |
| T8 | 四维配额已出口强制，但模型短期票据未接入 | 超额请求现在会被网关真正挡住；剩下的问题是网关只认共享令牌，身份可伪造。 | P1 | 管理端详细设计 §6.8、§6.11 | doing（配额已收敛，票据未接入） |
| T9 | 端侧 P1 剩余能力未交付（OIDC/设备准入、附件产物、本机执行端、会话内审批） | 端侧现在只是联调版：身份可冒充、工具只显示不执行；做完能凭登录 + 公司设备批准正式使用，工具在本机执行并逐次审批。 | P1 | 端侧设计 §0.6、§1.4–§1.7、§2.12、第 4/5 章 | open |
| T10 | 端侧 `/app` 开关与客户端边界未分离（WebUI 与 Electron 共用入口、无认证暴露面） | 端侧应用和浏览器测试页共用一个开关，开一个就等于开另一个；做完两条入口分开，默认只在本机可用。 | P1 | 端侧设计 §1.4–§1.6、部署安全 | open |

---

## T1 内核 `session/event` 日志仍是第二存储

**现状**
内核的会话日志由 `JsonlSessionPersistence` 落在 `<dataDir>/kernel-sessions`（`packages/dsh-kernel/src/composition.ts:58`），
而控制面权威状态（Entry / Document / Task）在 `packages/session-store`。设计 §3.1 要求「不存在内存态/持久态双事实源」，当前是「双持久态」。

**影响**
- 同一事实存在两份写路径，异常退出后两者可能不一致（对外可观察状态以 Session Store 为准，内核重放以 jsonl 为准）。
- 分叉/恢复时内核需重放 jsonl，与 Session Store 的 seq 空间无对账机制。

**收敛动作**
1. 以 `@deepseek-ai/dsh-session-persistence` 的 `SessionPersistence` 抽象为 seam，实现一个 provider：
   把内核 append 的 `session/event` 落到我们的 Commit Line（`commit()` 内的 entries），读取走 `readEntries()`。
2. `composition.ts` 中把 `JsonlSessionPersistence` 换成该 provider，jsonl 仅保留为调试导出（可选）。
3. `scripts/check-dsh-surface.ts` 已断言 seam 存在，改造后补一条断言：组合不再引用 `dsh-session-persistence-jsonl`。

**完成判据**
- `grep -r "JsonlSessionPersistence" packages/dsh-kernel/src` 无结果。
- 新增测试：写入 3 个 turn 后重建 kernel，内核重放出的消息序列与 `readEntries()` 完全一致。
- 崩溃夹具（`scripts/crash-fixture.ts`）在塞入内核事件后 `SIGKILL`，重启后不产生重复 entry。

**关联位置**
`packages/dsh-kernel/src/composition.ts`、`packages/session-store/src/store.ts`、`design/enterprise-agent-platform-on-dsh.md` §3.1

---

## T3 多实例接管与分片未验证

**一句话描述**
从「单机版」升级为「可扩容、可容灾的多人版本」，对用户来说就是更稳、更快、不停机。

**现状**
写权纪元（epoch）与跨实例 takeover 语义已实现，只有单进程测试覆盖。`ShardRouter`（一致性哈希分片）未落地，M1 为单实例直通。
`apps/control-plane` 启动时 `plane.recover()` 会扫描全部未终结任务——多实例同时启动会重复占权。

**影响**
无法水平扩容；两个控制面实例指向同一存储时，行为未定义（虽有 epoch 兜底，但缺验收）。

**收敛动作**
1. 补齐 `ShardRouter`：会话按 `sessionId` 一致性哈希落到实例，非本片会话的 HTTP/attach 请求返回重定向或 421。
2. 实现「恢复任务」的抢占互斥：启动扫描按分片过滤，且以 epoch 竞争决定谁续跑。
3. 多进程验收：同一 MySQL 起 2 个实例（`POBUDDY_SESSION_STORE=mysql`），随机提交，断言无重复 entry、无丢失 seq。

**完成判据**
- 新增 `tests/e2e/multi-instance.test.ts`：2 个实例 + 100 次提交，`seq` 连续且条目 id 唯一。
- 实例 A 被杀后实例 B 在 1 个租约 TTL 内接管该会话并继续 turn。

**前置条件**
T2 已收敛：MySQL 会话日志与治理台账可跨实例共享，本条可直接开工。

---

## T4 Worker 连接方向与生产执行端形态

**现状**
`packages/exec-host` 有 `InProcessExecHost` 与 `WsRemoteExecHost`（客户端）+ `startDumbWorker`（测试用的 WS **server** 哑执行端，`packages/test-support/src/dumb-worker.ts`）。
帧协议（invoke/result/cancel，callId 幂等）已定稿并有测试，但生产拓扑里 worker 应**主动外连**控制面注册，而非被动监听。

**影响**
worker 需要公网可达监听端口，无法部署在 NAT 后；无 worker 注册表，无法做能力路由（属阶段 2）。

**收敛动作**
1. 帧协议保持不变，反转连接方向：控制面提供 `/worker` accept 端点，worker 连接后发送 `register`（workerId、能力、并发额度）。
2. 控制面维护 `WorkerRegistry`：能力 → 可用 worker 池，按租约健康检查剔除。
3. 断连即让在途调用以 `EXEC_UNAVAILABLE` 结构化失败（现状已有该语义，需在注册表层复用）。

**完成判据**
- 新增测试：worker 外连注册 → 控制面路由一次工具调用 → 杀掉 worker → 在途调用返回 `EXEC_UNAVAILABLE`、后续路由到其余 worker。
- NAT 场景（worker 不监听任何端口）可完成调用。

---

## T5 性能门槛未量化

**现状**
attach 首屏已是「游标 + 尾部窗口 + 超窗 resync」，禁止全量重放；但没有基准数据支撑设计 §7 的「10 万条目首屏 < 2s」。

**影响**
无法判断首屏窗口默认值（当前 200 条）与 `readEntries` 的实现是否满足目标；后端换成 MySQL 后成本特征会变。

**收敛动作**
1. 写基准脚本：灌 10 万条目（直接走 `commit` 批量），测 `GET /sessions/:id/entries?since=…` 与 attach `hello` 首屏 P50/P95。
2. 结果落到 `scripts/bench.md` 或 CI 注释，作为回归基线。

**完成判据**
- `pnpm bench:attach`（脚本待建）输出 P95，且在 memory 与 MySQL 两种后端下均 < 2s；否则调整窗口或索引策略并在本文件记录决策。

---

## T6 执行面与治理执行链路未实现（范围外）

> 2026-12-25 更新：工具审批已内联到内核 `tools/pre-execute`（仅 `trusted` / 进程内能力，见 `TODO-agent-capabilities.md` G3）；
> 2026-12-26 增补：审批命中时挂起当前 turn、决策后恢复同一调用（G3a）已交付。
> 下列条目仍未收敛，其中 MCP / worker 工具级短期令牌归入 G3/M3 跟踪。

以下属于设计文档阶段 2/3 的**执行链路**，是未开工而非欠账，列在此处只为避免被误读为"已交付"：

- Capability Registry 的实际调度落地、`ContainerExecHost` / `ManagedWorkerExecHost`、容器池与镜像策略
- PEP 内联：把 DLP 规则挂到内核工具调用链（工具审批已内联，见 G3/G3a；DLP 目前只有策略台账与在线测试/预演接口）
- MCP / worker 工具级短期令牌签发（Provider 密钥已改为加密文件存储，见 `packages/governance/src/secrets.ts`；Vault/KMS 适配属后续）
- ~~Artifact Store 的真实对象存储与预签名/鉴权代理~~（2026-12-27 已交付本地内容寻址存储 + 票据下载：
  `packages/artifact-store`、`/app/api/artifacts/*`、端侧产物卡，见 [`office-suite.md`](office-suite.md) §9–§10）；
  剩余：S3/MinIO 后端、治理保留策略与 Store 对齐、管理台产物页

管理台 v1、治理台账（RBAC/策略版本化/配额/审批/审计导出）已落地，见 `packages/governance` 与 README「管理控制台」。

进入该阶段时，本文件改为按阶段拆分，并把上面 5 条欠账的收敛动作排入阶段 0（前置）。

---

## T8 四维配额已出口强制，但模型短期票据未接入

> 2026-12-27 更新：四维配额已在网关出口强制（X2 交付，见 [`TODO-agent-capabilities.md`](TODO-agent-capabilities.md) §7.1）：
> 目录快照携带 `quotas`，内核请求带 `sessionId/userId`，网关按 session > member > model > org 预检并按实际 usage 结算，
> 超限返回 429 + `retry-after`。**仍缺**短期 Model Ticket；`GatewayRequest` 的成员/会话身份仍可被持有共享令牌者伪造。

**现状**
- 控制面的 `QuotaGovernor` 支持 org / member / session / model 四维，管理台可预演与读写（`POST /admin/api/quotas/check`）。
- 网关按请求频率做令牌桶限流（`TokenBucketRateLimiter`）；四维配额已随目录快照下发并在出口强制（session > member > model > org，429 + `retry-after`）。
- 网关与控制面之间只靠 `GATEWAY_BEARER_TOKEN` + 内网边界，未实现「模型短期票据」。
  目录快照已带 etag 与 `maxStaleSeconds`（超期返回 `GATEWAY_CONFIG_STALE` 503）。

**影响**
- 四维配额的出口强制已生效；剩余风险是认证面：持有共享令牌即可直接调用任意已登记模型，
  并可自报 `userId/sessionId` 绕过成员/会话配额。
- 配额计数仍是网关进程内滚动窗口，重启归零；多实例下各实例独立计数；
  管理台的配额消耗与用量对账仍以控制面预演/手工上报为准，看不到网关侧真实计数。

**收敛动作**
1. ~~内核适配器在 `GatewayRequest` 中带上 `sessionId` 与 `userId`（由 `DshKernelHost` 在 `ensureSession` 时注入会话上下文）。~~（2026-12-27 已交付）
2. ~~目录快照增加 `quotas` 字段；网关复用 `@pobuddy/governance` 的 `QuotaGovernor`，在请求前按 `session > member > model > org` 判定，超限返回 `QUOTA_EXCEEDED` 与 `retry-after`。~~（2026-12-27 已交付）
3. 控制面签发短期 Model Ticket（HMAC，绑定 sessionId / memberId / model / exp），网关校验后才调用上游；票据失效返回 `GATEWAY_UNAUTHORIZED`。
4. 配额桶持久化（可选，随多实例 T3 一并评估），避免网关重启或多实例下额度不共享。
5. 网关用量自动回传控制面（模型维度 tokens/requests），让管理台对账与配额消耗反映出口真实用量。

**完成判据**
- 四维配额（已满足）：新增 e2e「成员配额设为 100 tokens/分，连续两次请求触发 429 且 `retry-after` 存在；会话配额优先于成员配额」；`tests/e2e/quota-gateway.test.ts`。
- 票据（待补）：票据过期/模型不匹配时网关返回 401 且不发起上游调用。
- 用量回传（待补）：完成一轮模型请求后，`/admin/api/reconciliation` 的网关侧计数自动更新，无需手工上报。
- `pnpm test` 全绿，`packages/governance/src/service.test.ts` 的配额断言不变。

**关联位置**
`apps/model-gateway/src/server.ts`、`apps/model-gateway/src/catalog.ts`、`packages/dsh-kernel/src/gateway-adapter.ts`、`packages/governance/src/quota.ts`、`design/管理端WEB功能详细设计.md` §6.8

---

## T9 端侧 P1 剩余能力未交付（OIDC/设备准入、附件产物、本机执行端、会话内审批）

**现状**
端侧已交付 WebUI 测试形态（控制面同源 `/app`）与 Electron 壳骨架，覆盖端侧设计第 2 章会话工作台与第 7 章全局状态：
会话列表（我的/归档）、新建会话（只展示已授权且就绪的模型）、会话详情（attach 续传/断线重连、提交/取消、归档/恢复、失败以 `system.notice` 呈现）、成员隔离与 viewer 只读、只读降级横幅、设置页。
未交付部分：

- **身份**：仍用 `x-pobuddy-user` 开发账号（仅审计字段，不是认证）；无 OIDC 授权码 + PKCE（§1.4）。
- **设备准入**：无设备注册、证书签发/吊销与准入门禁（§1.5–§1.6）。
- **附件与产物**：产物**下载**已交付（Artifact Store + 票据 + 端侧产物卡，2026-12-27）；仍缺附件上传、预览、
  预签名上传与保留策略对齐（见 [`office-suite.md`](office-suite.md) §9、§13）。
- **本机执行端**：控制面无 `/worker` 端点（另见 T4），桌面壳不注册执行端；工具调用只投影不执行（§1.7、第 5 章）。
- **会话内审批**：PEP 未内联到工具调用链（另见 T6），无审批卡与决策回传（§2.12）。
- 设计 §0.6 的阶段一验收要求「至少 3 名成员同时在线、以 Electron 形态为准」，当前只有单机 WebUI 形态的自动化覆盖。

**影响**
- 只能本机/受信内网用测试账号试用；一旦 `POBUDDY_APP_UI_ENABLED=1` 被误开到可路由地址，任何人可冒充任意成员（含 viewer 只读边界之外的读取）；入口粒度与暴露面收口见 T10。
- 含工具调用的 turn 只显示「已请求 · 本版本未执行工具」，无法审批或在本机执行；工作台不满足设计 P1「查看产物」一条。
- 端侧 P1 不能按设计 §0.6 宣称完成，生产构建默认也不暴露 `/app`。

**收敛动作**
1. 身份：接 OIDC（授权码 + PKCE），服务端签发会话凭据取代请求头；开发身份仅在开发令牌开启时保留，并限制回环地址。
2. 设备准入：设备注册/证书签发与吊销、准入状态参与 attach 与 `/app/api` 门禁；Electron 侧用系统安全存储保存证书。
3. 附件与产物：对象存储 + 预签名上传/下载 + 保留策略与审计，端侧补齐上传、预览、下载（联动 T6 的 Artifact Store）。
4. 本机执行端：控制面提供 `/worker` 注册端点，桌面壳实现执行端并上报能力（联动 T4）。
5. 会话内审批：把审批真正内联到内核工具调用链（联动 T6 PEP），端侧按 `approval.*` 事件渲染审批卡并回传决策。
6. 按 §0.6 补 Electron 形态、3 名成员并发的验收脚本。

**完成判据**
- OIDC：未登录访问 `/app/api/sessions` 返回 401；登录、过期、登出 e2e 全绿；`client-http.ts` 中 `x-pobuddy-user` 只出现在显式开发分支。
- 设备准入：未准入设备的 attach 与 `/app/api` 写入被拒（结构化错误码 + 审计），准入后可正常使用，吊销后立即失效。
- 附件与产物：下载半程已交付（`tests/e2e/artifacts.test.ts`，审计含 `artifact.download`）；待补「上传 → 提交引用 → 预览」，审计覆盖 `artifact.*` 全链。
- 本机执行端：桌面壳注册后，一轮含工具调用的 turn 在本机执行成功；审批卡批准/拒绝分别产生对应执行结果。
- 3 名成员同时在线（Electron 形态）完成各自会话，互相不可见；`pnpm verify:m1` 增加对应条目并通过。

**关联位置**
`apps/control-plane/src/client-http.ts`、`packages/client-app/src/assets/js/views/`、`apps/desktop/src/`、`design/端侧APP详细设计.md` §0.6、§1.4–§1.7、§2.12、第 4/5 章

---

## T10 端侧 `/app` 开关与客户端边界未分离（安全隐患处置）

**现状**
`POBUDDY_APP_UI_ENABLED` 是端侧形态的唯一开关，同时挂载 `/app` 静态页与 `/app/api`（`apps/control-plane/src/server.ts:186-230`、`packages/client-app/src/server.ts:86`）；Electron 壳没有本地页面，只 `loadURL` 同一地址（`apps/desktop/src/host.js:3`、`apps/desktop/src/main.js:48`），没有独立的端侧入口或凭据。开关关闭时 app 与 WebUI 一起不可用（`/app` 落到控制面 API 返回 `unknown route` 400）；开启后浏览器从同一发布端口也能访问，身份仍由可伪造的 `x-pobuddy-user` 头决定（T9）。Compose 的端口短语法把 `8787` 发布到宿主机全部网卡（`docker-compose.yml:60-61`），且 `POBUDDY_HOST` 在容器内固定为 `0.0.0.0`。

**影响**
- 无法按客户端形态放行：要让端侧 app 可用，就必须同时向可路由地址开放浏览器 WebUI；反之关闭开关会把 app 一起关掉。
- 目前只能靠部署约定兜底（回环绑定、内网、防火墙/反代），代码层没有任何约束；端口一旦发布到公网，等于匿名暴露端侧读取面（可跨成员读取）。
- README 曾把该开关描述为「WebUI 入口开关」，容易让人误以为端侧 app 有独立通路；描述已修正，但入口分离尚未实现。

**收敛动作**
1. 入口分离：给端侧增加独立开关与路径前缀（或独立监听端口），浏览器 `/app` 与端侧入口互不影响；Electron 壳改为加载端侧入口。
2. 与 T9 合并落地 OIDC + 设备准入：准入状态参与端侧入口与 `/app/api` 门禁，按设备证书/会话凭据判定身份，不再信任请求头。
3. 部署默认收紧：Compose 端口默认绑定 `127.0.0.1`（需要外部访问时显式改绑），`.env.example` 与启动日志提示暴露面。
4. 文档与告警：开启端侧开关时打印「端侧入口无认证，仅限受信网络」；README 保持「总开关」口径。

**完成判据**
- e2e：新增的端侧入口开关开启、`POBUDDY_APP_UI_ENABLED=0` 时 Electron 入口可用且浏览器 `/app` 返回 403/404；反向组合同样断言，证明两个入口互不牵连。
- 未携带设备凭据访问端侧入口与 `/app/api` 返回 401（与 T9 的 OIDC/准入判据共用）。
- `docker compose config` 断言默认端口绑定为 `127.0.0.1`；`pnpm verify:m1` 增加入口分离用例并通过。

**关联位置**
`docker-compose.yml`、`.env.example`、`apps/control-plane/src/server.ts`、`packages/client-app/src/server.ts`、`apps/desktop/src/host.js`、README「端侧形态」

---

## 维护规则

1. 新增欠账必须同时给出**可执行判据**，否则不放进来。
2. 收敛后删除对应小节，并在 git commit message 中引用编号（如 `fix(T1): ...`）。
3. M1 之外的口头承诺不得只留在对话里，一律落到本文件。
