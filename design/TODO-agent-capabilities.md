# TODO —— 连接器（MCP）/ 专家（AgentProfile）/ 插件（SKILLS）工作项跟踪

> 建立于 2026-12-25。与其它两份 TODO 的分工：
> - [`TODO.md`](TODO.md) 只跟踪 M1 已交付能力的欠账（T1–T10），口径是「已上线但未收敛」；
> - 本文件跟踪**尚未交付的三项用户能力**（G/M/E/S/X），包含它们共同的前置链路（工具执行）；
> - [`TODO-office.md`](TODO-office.md) 跟踪产物链与 Office 文档套件（O 组，2026-12-27 迁出）。
> 三者不重复登记；同一问题只在归属文件维护一次。
>
> 状态图例：`todo` 未开工 · `doing` 进行中 · `done` 已收敛 · `blocked` 被外部依赖阻塞 · `dropped` 取消
> 估算单位：人周（pw），含联调不含评审；上游按 `@deepseek-ai/dsh-*@0.3.0-rc.4` 复用折算。

## 1. 现状基线（2026-12-25，对照代码）

| 能力 | 用户可见形态 | 完成度 | 根因 |
|---|---|---|---|
| 连接器（MCP） | 端侧占位页「即将上线 / 未接入控制面」 | ≈0% | 内核未组合 `dsh-mcp-client`；无连接器实体/凭证/路由；工具执行链路缺失 |
| 专家（自定义 Agent） | 端侧占位页 | ≈0%（无设计契约） | 无 AgentProfile 实体；Session Document 无专家绑定；创建会话不接受系统提示/工具集 |
| 插件（SKILLS） | 管理端「共享资源」台账 + 端侧占位页 | ≈25–30% | 只有元数据登记/挂载台账；无内容存储、无挂载生效、无端侧目录、无执行 |

基线校验：交付前 `pnpm test` 全绿，但三项能力无任何用例（无 `tool` / `mcp` / `skill` / `expert` 相关断言）。

> 2026-12-26 更新：G / M / S / E 四组已交付，基线行仅作历史对照；当前状态见 §2 与 §10 变更记录。

共同前置（当时全部缺失）：

- `packages/dsh-kernel/src/composition.ts` 只装配 9 个 DSH 插件，**没有注册任何工具实现**；
- `packages/dsh-kernel/src/host.ts` 创建 agent 时只传 `provider/model/reasoningEffort`，`AgentConfig.tools` 不生效；
- `apps/control-plane/src/client-http.ts` 端侧新建会话硬编码 `tools: []`；
- `packages/exec-host` 的 `InProcessExecHost` / `WsRemoteExecHost` 只被自身测试使用，未接入内核；
- 端侧工具调用统一显示「已请求 · 本版本未执行工具」（`packages/client-app/src/assets/js/core/projection.js`）。

## 2. 工作项汇总

| 组 | 范围 | 项数 | 估算 | 当前状态 |
|---|---|---|---|---|
| G | 共用前置：工具注册/执行、ExecHost 路由、PEP 审批审计、会话级能力声明 | 6 | 6.5–8.5 pw | 5/6 done（G2a 待补） |
| M | 连接器 / MCP | 7 | 5–7 pw | 7/7 done |
| E | 专家 / 自定义 Agent | 8 | 5–7 pw | 8/8 done |
| S | 插件 / SKILLS | 7 | 6–8 pw | 7/7 done |
| X | 横切（管理端板块、配额出口、文档验收） | 3 | 2–3 pw | 3/3 done |
| **合计** | | **31** | **24.5–33.5 pw** | 30/31 done |

> O 组（产物与 Office 文档套件，`office-suite.md`）已于 2026-12-27 迁出至 [`TODO-office.md`](TODO-office.md)，本文件不再登记。

## 3. G. 共用前置（P0）

### G1 内核工具注册与执行 —— done

**现状（交付前）**：内核未注册任何工具，模型永远拿不到工具定义；`tool/result` 事件投影还把 `callId/name` 读成 `unknown`。

**交付内容**：

- 新增 `packages/dsh-kernel/src/tools.ts`：`KernelToolDescriptor` / `KernelToolRuntime`，把描述符编译成 DSH `ToolDefinition`，`execute` 经 `ExecHost.invoke` 执行，失败以 `HarnessError(code)` 抛出，成功返回 JSON 值。
- `DshKernelHost` 新增 `toolProvider`：按 `AgentConfig.tools` 解析描述符，在 `agents.create({ setup })` 中按会话作用域注册（逐出即回收）。
- `tool/result` 投影修复：从 `tool/call` 缓存 `callId → tool`，结果携带 `callId/tool/ok/errorCode`，摘要截断 2000。

**完成判据**：`packages/dsh-kernel/src/tools.test.ts` 覆盖执行成功/失败/策略拒绝/投影；`tests/e2e/tool-execution.test.ts` 断言 `tool.result` 条目与存储一致。

**关联位置**：`packages/dsh-kernel/src/tools.ts`、`host.ts`、`composition.ts`

### G2 ExecHost 接线与放置路由 —— done

**现状（交付前）**：ExecHost 只存在于包内测试，能力路由是管理端模拟。

**交付内容**：

- `PlatformOptions.tools` 注入 `PlatformTool[]`（描述符 + 进程内 handler），控制面装配 `InProcessExecHost`。
- `GovernanceService.resolveToolRoute`：按能力注册表判定——未注册/禁用/`code`/`device`/高合规会话 fail-closed；只有 `trusted` 且启用的能力路由到 `in-process`。
- 路由结果进入 `KernelToolAuthorization.placement`，非 `in-process` 一律 `EXEC_UNAVAILABLE`。

**完成判据**：未注册能力调用被拒并审计；`code`/`device` 能力拒绝理由含「执行端未接入」；高合规会话拒绝非容器执行。

**关联位置**：`packages/governance/src/service.ts`、`apps/control-plane/src/server.ts`、`packages/dsh-kernel/src/tools.ts`

**残余（G2a，todo，0.5 pw）**：禁用能力、高合规会话、`code`/`device` 能力的放置拒绝缺少自动化用例（实现已 fail-closed，`tests/e2e/tool-execution.test.ts` 目前只覆盖未注册能力）。

### G3 工具调用 PEP / 审批 / 审计 —— done

**现状（交付前）**：审批台账只能由管理端手工登记；PEP 未内联；工具调用无审计。

**交付内容**：

- 内核 `tools/pre-execute` 拦截：`KernelToolPolicy.authorize` 返回 allow / deny / approval-required；拒绝以 `{ kind:'deny', info:{ code } }` 落成结构化工具失败。
- `GovernanceService.authorizeToolCall`：能力/放置校验 + 审批策略（`requireFor`、`toolPatterns`）+ 同参数已批准命中（digest 一致、未兑换、未过期）→ allow；否则登记/复用 pending 审批并挂起（G3a）。
- `GovernanceService.recordToolResult`：写 `tool.result` 审计（参数摘要脱敏、结果摘要截断），成功时把命中的已批准审批标记 `redeemedAt`（一次性）。
- 审批决策仍走既有 `POST /admin/api/approvals/:id/decide`，超时 `sweepApprovals` fail-closed。

**完成判据**：`tests/e2e/tool-execution.test.ts` 覆盖「审批命中 → 挂起 → 批准后同一调用执行且审批被兑换」；审计含 `tool.authorize` / `tool.result`；G3a 交付前「未兑换前重复调用仍被拒」由一次性兑换语义保证。

**关联位置**：`packages/dsh-kernel/src/tools.ts`、`packages/governance/src/service.ts`、`packages/governance/src/types.ts`

### G3a 审批挂起/恢复 —— done

**现状（交付前）**：审批命中时拒绝本次调用，批准后由模型重试同一调用（`deny` + 提示语），turn 并未挂起。

**交付内容**：

- 内核组合引入 `@deepseek-ai/dsh-user-approval@0.3.0-rc.4`（`ctx.approval`），`tools/pre-execute` 在审批命中时返回 `ask` 而非 `deny`；批准（`allowed-once`）后 DSH 继续执行同一个 call，不需要模型重试。
- `KernelToolRuntime` 记录 `callId → approvalId`，新增 `hasPendingApproval` / `resolveApproval`；`KernelToolPolicy.awaitDecision` 由控制面注入，未注入时退化为原「拒绝 + 重试」语义。
- 治理域新增 `waitApprovalDecision`：轮询台账（file/MySQL 多实例下能看到其他实例的决策），按 `expiresAt` fail-closed；超时落 `expired` 并审计 `approval.timeout`，调用取消撤回 pending（`denied`）并审计 `approval.cancelled`，恢复执行记 `tool.authorize` allowed。
- 关闭/归档/reset 不再被挂起的 turn 拖死：`dropRuntime` 先取消内核 turn，再有界等待提交队列收尾。
- 投影修复：DSH 运行时上下文快照（`user/message` 且 `source.kind === 'runtime-context'`）不再伪装成用户输入进入 transcript。

**完成判据**：

- `tests/e2e/tool-execution.test.ts`：挂起期间只有 `assistant.message`、无 `tool.result`；批准后同一 `callId` 执行成功且审批写 `redeemedAt`；拒绝后工具不执行、结果带 `APPROVAL_REJECTED`；挂起期间取消 turn 返回 `ABORTED_BEFORE_DISPATCH` 且 pending 审批撤回（`approval.cancelled`）；挂起未决时关闭平台有界收尾。
- `packages/dsh-kernel/src/tools.test.ts`：ask 决策、批准后复用路由执行、非批准结果回收（含未知 callId 不误认领）。
- `packages/governance/src/service.test.ts`：等待期间批准/拒绝、超时落 `expired`、取消撤回 `denied` 与对应审计。

**关联位置**：`packages/dsh-kernel/src/composition.ts`、`host.ts`、`tools.ts`、`packages/governance/src/service.ts`、`apps/control-plane/src/server.ts`

### G4 会话级能力声明生效 —— done

**现状（交付前）**：`AgentConfig.tools` 只用于创建会话时的模型校验，不参与内核可见工具集。

**交付内容**：

- `ControlPlaneOptions.toolCatalog`：创建会话时校验声明的工具都在目录内，未知工具 `BAD_REQUEST` 拒绝。
- 内核只注册「本会话声明的工具」；未声明的工具模型不可见、调用即 `TOOL_NOT_FOUND`。
- 治理 `assertSessionCreate` 消费 `system.featureFlags['tools.execute']`：显式关闭时携带工具集的会话创建被拒（`ADMIN_POLICY_DENIED` 并审计）。
- 种子新增 `tools.execute: true`，属于可配置开关而非隐藏行为。

**完成判据**：未知工具创建会话 4xx；关闭开关后带工具创建 4xx；未声明工具即使目录存在也不出现在模型工具集（`tests/e2e/tool-execution.test.ts`）。

**关联位置**：`apps/control-plane/src/runtime.ts`、`packages/governance/src/seed.ts`、`packages/governance/src/service.ts`

## 4. M. 连接器 / MCP

| ID | 工作项 | 依赖 | 完成判据 | 估算 | 状态 |
|---|---|---|---|---|---|
| M1 | 引入 `@deepseek-ai/dsh-mcp-client@0.3.0-rc.4` 并纳入内核组合与依赖面闸门 | G1 | mock MCP server 的工具出现在模型工具集并可执行 | 1 pw | done |
| M2 | 连接器实体与目录 CRUD（传输方式、端点、状态、审计） | — | 管理端可增删改查，变更留痕 | 1 pw | done |
| M3 | MCP 凭证管理（加密存储/Vault、按成员或团队授权、工具级短期令牌） | G3 | 凭证明文不出现在日志/审计/端侧 | 1–2 pw | done |
| M4 | 工具命名空间映射与能力注册（`mcp.<connector>.<tool>`）、放置策略 | G2 | 未注册 MCP 工具 fail-closed；能力页可见 | 1 pw | done |
| M5 | 连接生命周期：测试连接、健康检查、重连、断开、吊销 | M1/M3 | 断连后调用返回结构化失败并审计 | 1 pw | done |
| M6 | 端侧连接器页与 `/app/api/connectors`（全部/已连接/授权与断开） | M2/M5 | 未授权不返回；断开即时生效 | 1 pw | done |
| M7 | 验收：mock MCP server 契约、断连/超时/取消、越权 | M1–M6 | 用例全绿并纳入 `pnpm verify:m1` 扩展集 | 1 pw | done |

> 实现口径：工具命名最终采用 `mcp__<serverName>__<rawName>`（MCP 公共约定，替代本表早期 `mcp.<connector>.<tool>` 写法），与 `dsh-mcp-client` 的 `publicToolName` 同规则，已写入 §4.1 契约。

> 设计缺口：连接器在 `design/` 中没有独立章节，M2/M3/M6 的字段与交互需先补契约（可复用管理端 §9「共享资源」的授权模式）。

### 4.1 连接器契约（2026-12-26 补，M2/M3/M6 前置）

**数据模型**（治理域快照 `connectors[]`；v2 快照缺该字段时按空数组迁移，无需升版本）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `cnr-<uuid>`，创建后不可变 |
| `name` | string | 展示名，组织内唯一 |
| `serverName` | string | MCP 命名空间，`[A-Za-z0-9_-]{1,32}`；模型可见名为 `mcp__<serverName>__<rawName>` |
| `transport` | `stdio` \| `streamable-http` | 传输方式 |
| `command` / `args` / `cwd` | string \| null / string[] / string \| null | stdio 启动参数；`command` 受部署白名单约束 |
| `url` | string \| null | streamable-http 端点；只接受 `https://` 或本机 `http://127.0.0.1|localhost` |
| `headerNames` | string[] | 附加请求头名字；值只存 `SecretStore`，不落快照 |
| `toolCallTimeoutMs` | number | 单次工具调用预算（1 000–120 000 ms） |
| `tools` | `{name,rawName,description,parameters,enabled}[]` | 最近一次探测/连接得到的工具清单；`name` 为模型可见名，`parameters` 为 inputSchema |
| `status` | `disconnected` \| `connected` \| `error` | 运行态；进程重启后统一回落为 `disconnected` |
| `enabled` | boolean | 停用后工具一律 fail-closed |
| `credentialRef` / `credentialHint` | string \| null | `mcp-connector/<id>` 与末 4 位提示；明文不出服务端 |
| `credentialUpdatedAt` | string \| null | 凭证最后写入时间 |
| `visibility` | `{allMembers, memberIds, teamIds}` | 默认不授权任何成员（与模型可见性一致） |
| `revokedMemberIds` | string[] | 成员级断开/吊销，优先于 `visibility` |
| `lastProbeAt` / `lastProbeResult` / `lastError` | string \| null | 最近一次测试/连接结论（脱敏文本） |
| `createdAt` / `updatedAt` / `origin` | | 审计字段 |

**状态机**：`disconnected → connected`（连接成功）或 `→ error`（连接失败，保留脱敏原因）；`connected → disconnected`（主动断开、停用、删除、吊销）。成员级「断开」不改连接器状态，只写 `revokedMemberIds`，立即影响工具受理。停用/删除/吊销必须先断开底层连接，再撤销工具能力。

**管理端 API**（`/admin/api/connectors`，新增权限位 `connectors:read|write`，admin 及以上可写）：

- `GET /connectors`：列表 + 工具清单 + 授权计数（不含凭证与端点明文之外的敏感值）。
- `POST /connectors`：`{name,serverName,transport,command?,args?,cwd?,url?,headerNames?,toolCallTimeoutMs?,visibility?}`。
- `PATCH /connectors/:id`：更新可改字段（`serverName` 不可改；变更后旧工具能力先下线）。
- `DELETE /connectors/:id`：先断开、撤销全部工具能力、清空凭证，再删除记录（审计 `connector.delete`）。
- `PUT /connectors/:id/secret`：`{token?, headers?: Record<string,string>}`，只写不读，返回 `credentialHint`。
- `POST /connectors/:id/probe`：测试连接，返回工具名摘要与耗时，不改变 `status`。
- `POST /connectors/:id/connect` / `POST /connectors/:id/disconnect`：真实连接/断开，结果写入 `status` 与审计。
- `PUT /connectors/:id/visibility`：`{allMembers, memberIds, teamIds}`。
- `POST /connectors/:id/revoke`：断开 + 清空凭证 + 停用（不可恢复，需重新录入凭证并启用）。

**端侧 API**（`/app/api/connectors`）：

- `GET /connectors?filter=all|connected`：只返回「启用 + 已连接 + `visibility` 命中 + 未被吊销」的连接器；字段 `{id,name,transport,status,toolCount,tools:[{name,title}],credentialSet,lastProbeAt}`，不含命令、URL、header 名与凭证。
- `POST /connectors/:id/disconnect`：本人断开（写 `revokedMemberIds`，审计 `connector.member.disconnect`），下一次工具受理即拒（`CONNECTOR_NOT_AUTHORIZED`）。
- 未授权连接器在列表与动作中都按 404 处理，不泄露存在性。

**工具命名与能力登记**：连接/探测成功后按 `mcp__<serverName>__<rawName>` 登记能力（`trustLevel: 'trusted'`，`version` 取连接器 `updatedAt` 摘要）。停用/断开/删除时把对应能力置 `enabled=false` 并写明 `denyReason`，保证「能力页可见 + 未注册 fail-closed」。

**执行链与错误码**：`toolRoute`（注册/启用/连接状态/成员授权/高合规）→ 审批策略（G3）→ `McpToolExecHost.invoke` → `tool.result` 审计。

| 错误码 | HTTP | 触发 |
|---|---|---|
| `CONNECTOR_NOT_FOUND` | 404 | 连接器不存在或对当前成员不可见 |
| `CONNECTOR_DISABLED` | 409 | 连接器停用/已吊销 |
| `CONNECTOR_NOT_CONNECTED` | 409 | 底层会话不可用（断开、崩溃、启动失败） |
| `CONNECTOR_NOT_AUTHORIZED` | 403 | 成员不在授权范围或已主动断开 |
| `MCP_TIMEOUT` | 504 | 超过 `toolCallTimeoutMs`，底层请求被取消 |
| `MCP_ABORTED` | 400 | turn 取消，调用中止 |
| `MCP_TOOL_FAILED` | 502 | MCP server 返回错误或协议失败 |

**安全边界**：凭证明文只存在于 `SecretStore` 与执行进程内存；管理台、端侧、审计、日志、错误文本只出现 `credentialHint`。stdio `command` 必须命中部署白名单（`POBUDDY_MCP_ALLOWED_COMMANDS`，逗号分隔，缺省只允许 `node`），`cwd` 必须是绝对路径。

### 4.2 M1–M7 交付记录（2026-12-26）

**实现位置**

| 层 | 文件 | 内容 |
|---|---|---|
| 协议 | `packages/protocol/src/errors.ts` | 新增 `CONNECTOR_*` / `MCP_TIMEOUT` / `MCP_ABORTED` / `MCP_TOOL_FAILED` |
| 治理类型 | `packages/governance/src/types.ts` | `McpConnector`、`ConnectorView`、`MemberConnectorView`、`McpRunSpec`、`McpConnectorRuntimePort`；`Permission` 增 `connectors:read\|write` |
| 治理服务 | `packages/governance/src/service.ts` | 连接器 CRUD、凭证写入、probe/connect/disconnect/revoke、可见性、端侧列表与成员断开、工具目录与 `isConnectorTool`、60s 一次性工具令牌；`toolRoute` 追加 MCP 分支（禁用/未连接/未授权分别 fail-closed） |
| 治理 HTTP | `packages/governance/src/http.ts` | `/connectors` 全部管理端路由（§4.1 清单） |
| 内核运行时 | `packages/dsh-kernel/src/mcp.ts` | `McpRuntime`：`@modelcontextprotocol/client` 连接池、stdio/streamable-http、probe/connect/invoke/close、超时与取消映射、错误文本脱敏；`McpToolExecHost` 经治理域令牌消费后发起调用 |
| 内核宿主 | `packages/dsh-kernel/src/host.ts` / `index.ts` | `host.mcp()` 懒加载运行时，`shutdown()` 关闭连接池 |
| 控制面装配 | `apps/control-plane/src/server.ts` | 工具目录合并平台工具与连接器工具；`resolveToolRoute` 对 MCP 工具走 `McpToolExecHost`；注入 `isMcpCommandAllowed` 白名单 |
| 端侧 API | `apps/control-plane/src/client-http.ts` | `GET /app/api/connectors?filter=all\|connected`、`POST /app/api/connectors/:id/disconnect` |
| 端侧 UI | `packages/client-app/src/assets/js/views/connectors.js` | 全部/已连接筛选、断开确认、只读与错误态 |
| 端侧静态托管 | `packages/client-app/src/server.ts` | 资源白名单登记 `js/views/connectors.js`（字面量白名单，漏登记即 404） |
| 管理台 UI | `packages/governance/src/ui/app.js` | 新增「连接器 / MCP」板块：清单、登记/编辑、凭证、测试、连接/断开、授权、吊销、删除与工具详情 |

**关键决策**

1. 连接器实体落 `GovernanceSnapshot.connectors`，`normalizeV2` 对缺失字段补空数组，不升 `schemaVersion`。
2. 凭证存 `SecretStore`（引用 `mcp-connector/<id>`，值 `{token,headers}`），快照只留 `credentialHint`（`maskSecret(token)` 末 4 位）。
3. `dsh-mcp-client` 只用于 `McpClientHost.validate` 配置校验与命名契约；传输与连接池由 `packages/dsh-kernel/src/mcp.ts` 直连 `@modelcontextprotocol/client`，避免其插件级注册绕过治理域的能力登记。
4. `McpToolExecHost.kind = 'in-process'`；`disconnect` 不清空工具与能力，让 `toolRoute` 返回 `CONNECTOR_NOT_CONNECTED`（满足 M5「断连后结构化失败并审计」），停用/吊销/删除才把工具 `enabled=false` 并下线能力。
5. `connectorToolCatalog()` 只按 `enabled` 过滤、不按连接状态过滤，保证断连后仍能命中 `CONNECTOR_NOT_CONNECTED` 而不是 `TOOL_NOT_FOUND`。

**验收**

- `tests/e2e/mcp-connector.test.ts`（4）：连接后工具进入模型工具集并执行、审计含 `connector.tool.token`（只记 tokenId）；断连后 `CONNECTOR_NOT_CONNECTED`；越权成员 `CONNECTOR_NOT_AUTHORIZED` 且端侧不返回、本人断开即时生效；超时 `MCP_TIMEOUT`。
- `packages/dsh-kernel/src/mcp.test.ts`（5）：命名规则、探测、调用成功/失败、超时/取消、断连与启动失败且错误文本不含凭证。
- `tests/e2e/client-app.test.ts`：新增静态资源白名单完整性断言（目录内全部非测试脚本都能取到，防新增视图漏登记）。
- `pnpm check:dsh` 新增 `@deepseek-ai/dsh-mcp-client` 依赖面断言；`pnpm verify:m1` 新增 `M1–M7` 行。

## 5. E. 专家 / 自定义 Agent

| ID | 工作项 | 依赖 | 完成判据 | 估算 | 状态 |
|---|---|---|---|---|---|
| E1 | 设计契约：AgentProfile 数据模型、生命周期、与 Document/资源关系 | — | `design/端侧APP详细设计.md` §4.9 已补并由实现验证 | 0.5 pw | done |
| E2 | AgentProfile 实体 + 治理服务（版本、发布/下线、RBAC、审计） | E1 | CRUD 与发布/下架全链路审计 | 1.5 pw | done |
| E3 | 会话绑定：`expertId/expertVersion` 写入 Document，创建时解析为 AgentConfig 并锁版本 | G4 | 同一专家不同版本会话互不影响 | 1 pw | done |
| E4 | 端侧专家 API（我的/全部/领域筛选/详情） | E2 | 未授权专家不返回；分页可用 | 1 pw | done |
| E5 | 创建专家：对话生成配置 → 预览确认 → 保存 | E2 | 生成结果需显式确认，不自动发布 | 1–2 pw | done |
| E6 | 专家广场：管理员发布/下架、使用量、排序 | E2 | 下架后新会话不可选 | 1 pw | done |
| E7 | 专家与模型/工具/技能/知识库绑定生效 | G1、S2 | 绑定的工具与技能在会话内真实可用 | 1 pw | done |
| E8 | 授权、配额与测试：成员可见性、使用统计、越权 | E2/E3 | 越权使用 403 并审计 | 1 pw | done |

> 契约位置：`design/端侧APP详细设计.md` §4.9（数据模型、生命周期、会话绑定、端侧/管理端 API、错误码与审计）。交付记录见 §5.1。

### 5.1 E1–E8 交付记录（2026-12-26）

**实现位置**

| 层 | 文件 | 内容 |
|---|---|---|
| 协议 | `packages/protocol/src/errors.ts` / `document.ts` | `EXPERT_NOT_FOUND` / `EXPERT_OFFLINE` / `EXPERT_NOT_AUTHORIZED` / `EXPERT_NOT_READY` / `EXPERT_GENERATE_FAILED`；`SessionDocument.expert = {id,version}` 与 `createDocument({expert})` |
| 治理类型 | `packages/governance/src/types.ts` | `AgentProfile`、`ExpertConfig`、`ExpertVersion`、`ExpertVisibility`、`ExpertStats`、`ExpertView`、`MemberExpertView`、`ExpertDraft`、`ResolvedExpert`、`SessionExpertRef`；权限位 `experts:read\|write\|publish` |
| 治理服务 | `packages/governance/src/service.ts` | 专家 CRUD、发布/下架/删除、授权、排序、端侧目录与详情、`resolveExpertForSession`、`bindExpertOnCreate`、`sessionExpertRef` / `expertRefOf`、`generateExpertDraft`、端侧创建/编辑草稿；创建与发布时校验模型、工具目录、技能版本与知识资源 |
| 治理 HTTP | `packages/governance/src/http.ts` | `/experts` 全部管理端路由与 `EXPERT_*` 状态映射 |
| 种子 | `packages/governance/src/seed.ts` | 三个演示专家（治安态势/案件办理/公文起草）与 `document-outline` 技能；`normalizeV2` 缺字段补空数组 |
| 控制面 | `apps/control-plane/src/runtime.ts` / `client-http.ts` / `server.ts` | `createSession({expert})` 写入 Document；`/app/api/experts` 四个路由；会话创建支持 `expertId`（模型可省略）并合并技能、工具与系统提示；工具目录 `names()` 供管理端表单；`EXPERT_*` 状态映射 |
| 内核 | `packages/dsh-kernel/src/host.ts` | `systemPrompt.section({name:'pobuddy:expert', order:100, interpolate:false})`，在部署人设之后追加专家提示 |
| 端侧 UI | `packages/client-app/src/assets/js/views/experts.js`、`core/http.js`、`app.js`、`server.ts` | 广场/我的、领域与关键词筛选、分页、详情、使用专家建会话、描述→生成→预览→保存草稿；静态资源白名单登记 |
| 管理台 UI | `packages/governance/src/ui/app.js` | 第 14 个板块「专家 / Agent」：清单、创建/编辑、发布/下架、授权（成员/团队/全员）、排序/推荐、删除与详情 |
| 验收 | `tests/e2e/experts.test.ts`、`packages/governance/src/service.test.ts`、`scripts/verify-m1.ts` | 新增 E 行与专家段单测 |

**关键决策**

1. 版本快照不可变，`SessionDocument.expert` 只记 `{id,version}`：发布/下架只影响新会话，已绑定会话（含内核逐出后重建）继续使用锁定版本。
2. 端侧只允许编辑本人草稿；已发布专家改配置必须由管理员发布新版本，删除只允许从未发布过的草稿。
3. 专家绑定技能沿用挂载链路（`mountSkillsOnCreate`，锁定版本），并自动追加 `skill` 工具；知识库当前只登记校验、不注入内容。
4. 创建会话前一次性完成模型（启用 + Provider 就绪 + 成员可见）、工具目录、技能授权、知识资源与配额校验，失败写 `expert.use` denied 审计。
5. 草稿生成走模型网关 `/v1/stream` 单轮结构化输出，只回显不落库、不自动发布；无网关或无可用模型时 `EXPERT_GENERATE_FAILED`。
6. `listExperts()` 同时下发成员、团队、模型、工具名与可绑定技能/知识，管理端表单不再自行推导候选。

**验收**

- `tests/e2e/experts.test.ts`（4）：广场/我的/领域/关键词/分页与未授权按 404；`expertId` 建会话、发布 v1.1.0 后旧会话仍锁 v1.0.0、新会话携带新系统提示；下架 409、越权 403、`expert.bind` / `expert.use` 审计与使用量；绑定技能在会话内加载；草稿生成不落库、保存后仅本人可改、默认授权不可见、删除限制。
- `packages/governance/src/service.test.ts` 专家段（6）：发布/版本冻结/删除限制、配置校验、端侧目录与详情脱敏、会话解析 fail-closed、统计与 Document 引用、RBAC。
- `pnpm verify:m1` 新增 `E1–E8` 行。

**残余**

- 知识库只做绑定登记，尚未在会话内注入正文（与 S 组相同的边界）。
- 草稿生成是单轮描述，不支持多轮追问式细化。
- 配额沿用成员/会话配额校验，暂无专家级独立配额。
- 授权只到成员/团队层级，暂无部门层级与申请审批流。

## 6. S. 插件 / SKILLS

| ID | 工作项 | 交付现状 | 状态 |
|---|---|---|---|
| S1 | 技能包内容存储：对象存储/内容寻址 + 真实 checksum 与签名 | `skill-content.ts` 内容寻址 + HMAC 签名；加载时重算 | done |
| S2 | 技能包格式与解析，接入 `dsh-skill` | 不挂 `dsh-tool-skill`；按会话追加 `skill` 工具 | done |
| S3 | 挂载真实生效：锁版本，升级只影响新请求 | `resolveSkillSelection` + 内核逐出重激活 | done |
| S4 | 端侧资源目录与挂载 + `/app/api/resources` | 技能页、会话资源侧栏已接 | done |
| S5 | 授权范围强制（org/team/member） | 可见性过滤 + 挂载越权审计 | done |
| S6 | 升级/回滚真实生效与受影响会话通知 | 显式确认 + 影响面清单 + 内核逐出 | done |
| S7 | 执行隔离与统计 | 脚本默认拒绝；调用统计落 `stats` | done（无容器沙箱） |

> 口径：技能正文不入会话快照，只存内容寻址根 `contentRef`；签名密钥在 `SecretStore` 首次生成。不挂 `dsh-tool-skill` 是为了避免 `skill` 工具全局注册绕过治理域挂载与 PEP，改为按会话追加工具描述符并复用 `dsh-skill` 的注册表与渲染。
>
> 隔离：当前没有容器沙箱，含脚本扩展名的技能包默认拒绝发布（`POBUDDY_SKILL_ALLOW_SCRIPTS=1` 才放行登记）；技能包内脚本永不执行，模型只能读取正文。
>
> 现有可复用资产：`packages/governance` 的资源注册/版本/发布下线、挂载策略、升级影响、引用审计；`design/端侧APP详细设计.md` §4.7–§4.8（P2）已定义端侧交互。

## 7. X. 横切

| ID | 工作项 | 依赖 | 完成判据 | 估算 | 状态 |
|---|---|---|---|---|---|
| X1 | 管理台新增「专家」「连接器」板块与权限位 | E2/M2 | 导航 14 个板块；专家/连接器权限位生效，越权 403 | 1 pw | done |
| X2 | 四维配额与用量在出口强制（T8），用于技能/连接器计量 | T8 | 超限 429 且 `retry-after` 存在 | 1 pw | done |
| X3 | 更新功能清单、验收矩阵与开关文档 | 各组 | 三份清单状态与代码一致 | 0.5 pw | done（连接器/技能/专家口径已同步，`verify:m1` 增 E 行） |

### 7.1 X2 交付记录（2026-12-27）

**实现位置**

| 层 | 文件 | 内容 |
|---|---|---|
| 治理类型 | `packages/governance/src/types.ts` | `GatewayConfigSnapshot.quotas`：四维配额随目录快照下发 |
| 治理服务 | `packages/governance/src/service.ts` | `gatewayConfig()` 输出 `state.quotas`；etag 同时覆盖 models 与 quotas（只改配额也会刷新） |
| 配额判定 | `packages/governance/src/quota.ts` | 导出 `selectQuotaPolicy`；新增 `adjust()` 结算实际用量；`QuotaDecision.dimension` 标明命中维度；`queue` 仅限并发维度，token 超限始终 `reject-429` |
| 网关目录 | `apps/model-gateway/src/catalog.ts` | `GatewayCatalogSnapshot.quotas`；静态目录支持注入配额；HTTP 目录兼容缺省字段（按未配置处理） |
| 网关出口 | `apps/model-gateway/src/server.ts` | 请求前按 `session > member > model > org` 预检（估算输入 tokens + 当前并发），结束后按上游 `usage` 结算；超限 429 + `retry-after` + `QUOTA_EXCEEDED` 错误帧；`onExceed: 'queue'` 只在并发维度做有界排队 |
| 内核适配器 | `packages/dsh-kernel/src/gateway-adapter.ts` | `GatewayRequest` 带 `sessionId`（DSH `GenerateOptions.sessionId`）与 `userId`（`resolveIdentity`） |
| 内核宿主 | `packages/dsh-kernel/src/host.ts` | `KernelSessionSpec.owner` 与 `owners` 映射，逐出即回收；适配器按会话解析成员身份 |
| 控制面 | `apps/control-plane/src/runtime.ts` | 提交时把 `document.owner` 传入 `ensureSession` |
| 构建面 | `packages/governance/package.json`、`vitest.config.ts`、`tsconfig.base.json` | 新增 `@pobuddy/governance/quota` 子路径导出，网关只加载配额模块，不引入管理台服务面 |

**口径**

1. 预检按输入估算（`estimateInputTokens`）占用额度，结算按上游最终 `usage`（输入+输出）修正差额；未拿到 usage（失败/中止）保留预占，避免漏计。
2. 被拒绝的请求不消耗 token 额度，但计入请求数（防止超限后无限重试）；`retry-after` 取当前分钟窗口剩余秒数。
3. 未携带 `sessionId/userId` 的请求只命中 model/org 维度；技能正文与连接器工具结果进入后续 prompt，且每次工具回环都会再发起一次模型请求，因此技能/连接器用量同时体现在 tokens 与请求数上，不需要旁路计数（“技能/连接器计量”）。
4. 配额计数与治理域一致，仍是进程内滚动窗口；多实例共享额度需要后续把桶持久化（与 T8 的票据/多实例议题一并跟进）。

**验收**

- `tests/e2e/quota-gateway.test.ts`（4）：控制面提交把 `sessionId/userId` 带到网关；成员配额第 2 次请求 429 且 `retry-after > 0`、被拒请求不调用上游；会话配额（10）优先于成员配额（1000）按会话拒绝；`onExceed: 'queue'` 时并发第二请求等待槽位而非 429。
- `packages/governance/src/quota.test.ts`（4）：四维优先级、token 超限不排队、预检+结算差额、未配置配额默认放行与负值归零。
- `packages/dsh-kernel/src/host.test.ts` 新增身份注入用例。
- `pnpm verify:m1` 新增 `X2` 行。

**残余**

- 模型短期票据（T8 收敛动作 3）未包含在 X2：网关仍以共享 bearer token + 内网边界认证，成员/会话身份来自内核请求且可被持有共享令牌者伪造，需由 T8 继续收口。
- 网关用量回传控制面（T8 收敛动作 5）未包含在 X2：管理台的配额消耗/对账仍以控制面预演或手工上报为准，看不到网关侧真实计数；配额桶也仍是进程内滚动窗口。

## 8. 建议实施顺序

1. **G1 → G4**（本次已完成）：没有工具执行，后续全是台账。
2. **S1 → S3**：管理端近 30% 地基已存在，最快跑通「上传 → 挂载 → 会话生效」。
3. **M1 → M5**（已完成），并行 **M6** 与端侧工作台改造（已完成）。
4. **E1 → E3**：先补设计契约，再做实体与会话绑定。
5. 最后做 X1–X3 与各组验收用例。

## 9. 维护规则

1. 每项状态变化必须同批更新本文件；`done` 必须附可执行判据与用例位置。
2. 新增工作项沿用 `组-序号` 编号（如 `M8`、`G3a`），不重排既有编号。
3. 完成项保留 30 天后归档到文末「已收敛」小节，不直接删除，便于回溯。

## 10. 变更记录

### 2026-12-25 · G1–G4 交付

- 新增 `packages/dsh-kernel/src/tools.ts`：描述符 → DSH `ToolDefinition`，执行经 `ExecHost`，策略/路由由控制面注入。
- `DshKernelHost` 支持按会话声明注册工具（`agents.create({ setup })`）、`tools/pre-execute` 拦截、`tool/call → tool/result` 名称配对与 `errorCode` 投影。
- 控制面新增 `PlatformOptions.tools` / `PlatformTool`（`apps/control-plane/src/platform-tools.ts`，内置 `platform.echo` 自检工具，`POBUDDY_TOOLS=echo` 启用）。
- 治理域新增 `toolRoute` / `authorizeToolCall` / `recordToolResult`；创建会话消费 `tools.execute` 开关；`ApprovalRequest.redeemedAt` 实现一次性审批。
- 新增用例：`packages/dsh-kernel/src/tools.test.ts`（5）、`tests/e2e/tool-execution.test.ts`（4）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 169 passed / 3 skipped；`pnpm check:dsh` 通过。
- 记录：G2a、G3a 两项残余已登记，G 组由 4 项调整为 6 项（总数 29 → 31）。

### 2026-12-26 · 复核

- `toolRoute` 改为异步并内联审计后重跑 `pnpm verify:m1`：17 项全部 PASS，M1 矩阵无回归。
- 交付口径未变：G 组 4/6 done，下一步取决于是否开工 G2a / G3a 或 M/E/S 组。

### 2026-12-26 · G3a 交付（审批挂起/恢复）

- 内核组合新增 `@deepseek-ai/dsh-user-approval`：审批命中时 `tools/pre-execute` 返回 `ask`，经 `approval/request` 接缝挂起当前 turn，批准后继续执行同一个 call。
- `KernelToolRuntime` 新增 `hasPendingApproval` / `resolveApproval` 与 `callId → approvalId` 缓存；`KernelToolPolicy.awaitDecision` 由控制面注入，缺失时保持原「拒绝 + 重试」语义。
- 治理域新增 `waitApprovalDecision`（轮询台账、多实例可见、超时/取消 fail-closed），新增审计 `approval.cancelled`，等待恢复记 `tool.authorize`。
- 修复运行时上下文快照被投影成 `user.message` 的问题；端侧工具卡片待结果文案改为「已请求 · 等待执行结果」。
- 新增/更新用例：`tests/e2e/tool-execution.test.ts`（挂起→批准、挂起→拒绝、挂起→取消、挂起未决关闭）、`packages/dsh-kernel/src/tools.test.ts`（ask/批准/非批准）、`packages/governance/src/service.test.ts`（批准/拒绝/超时/取消）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 177 passed / 3 skipped；`pnpm check:dsh` 通过；`pnpm verify:m1` 17 项全 PASS（新增 1.7 工具执行与审批挂起）。
- 记录：G3a 收敛，G 组 5/6 done（余 G2a）。

### 2026-12-26 · M1–M7 交付（连接器 / MCP）

- 协议与治理域：新增 `CONNECTOR_NOT_FOUND`/`CONNECTOR_DISABLED`/`CONNECTOR_NOT_CONNECTED`/`CONNECTOR_NOT_AUTHORIZED`/`MCP_TIMEOUT`/`MCP_ABORTED`/`MCP_TOOL_FAILED` 错误码；`GovernanceSnapshot.connectors` 与 `connectors:read|write` 权限位；连接器 CRUD、凭证写入、probe/connect/disconnect/revoke、可见性、端侧列表与成员断开、60 秒一次性工具令牌全部落地（`types.ts` / `service.ts` / `http.ts` / `store.ts` / `seed.ts`）。
- 内核新增 `packages/dsh-kernel/src/mcp.ts`：`McpRuntime` 用 `@modelcontextprotocol/client` 管理 stdio/streamable-http 连接池，`McpToolExecHost` 消费治理域令牌后发起调用；`DshKernelHost.mcp()` 懒加载，`shutdown()` 关闭连接池。握手与列工具使用独立 10s 预算，不占用 `toolCallTimeoutMs`（否则小调用预算会把慢启动误判为连接失败）。
- 控制面装配：工具目录合并平台工具与连接器工具，`resolveToolRoute` 对 `mcp__*` 走 MCP 执行宿主；`POBUDDY_MCP_ALLOWED_COMMANDS` 命令白名单（缺省仅 `node`）。
- 管理台新增「连接器 / MCP」板块（12 → 13）：清单、登记/编辑、凭证、测试、连接/断开、授权、吊销、删除与工具详情。端侧新增连接器页与 `/app/api/connectors`（全部/已连接筛选、本人断开即时生效）；端侧静态资源白名单补登记 `js/views/connectors.js`，并新增「目录内脚本必须全部可取」的 e2e 断言防回归。
- 依赖面：`pnpm check:dsh` 新增 `@deepseek-ai/dsh-mcp-client` 断言（仅 `McpClientHost`，无默认导出）。
- 用例：`packages/dsh-kernel/src/mcp.test.ts`（5）、`tests/e2e/mcp-connector.test.ts`（4，含 `tests/e2e/fixtures/mcp-mock-server.mjs`）；`pnpm verify:m1` 增至 18 项（新增 `M1–M7` 行）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 186 passed / 3 skipped；`pnpm check:dsh` 通过；`pnpm verify:m1` 18 项全 PASS。
- 记录：M 组 7/7 done（累计 12/31）；X1 连接器板块完成（专家板块待 E2），X3 连接器口径已同步；G2a 仍待补。

### 2026-12-26 · S1–S7 交付（技能包）

- 治理域新增 `skill-content.ts`（内容寻址存储、规范化序列化、HMAC-SHA256 签名与常量时间验签、memory/file 两种 store）与 `skill-package.ts`（frontmatter 解析、路径白名单、大小/文件数上限、NUL 与脚本扩展名拒绝）。
- `SharedResource` 扩展技能字段（`displayName/description/whenToUse/category/tags/visibility/contentRef/entry/scripts/invocation/versions/stats`）；新增 `SkillView`/`SkillCatalogEntry`/`ResourceStatus`/`SessionResourceRef`/`SkillVerification`/`SkillUpgradeResult` 等类型；成员支持 `teams`。
- 治理服务新增技能台账：`createSkill`/`updateSkill`/`publishSkillVersion`/`rollbackSkill`/`verifySkill`/`skillVersionContent`/`listSkills`/`bootstrapSkills`；挂载侧新增 `resolveSkillSelection`/`mountSkillsOnCreate`/`mountResource`/`unmountResource`/`sessionResourceRefs`/`sessionSkillCatalog`/`loadSessionSkill`；升级/回滚只更新 `follow-latest` 挂载，有受影响会话必须显式确认，成功后逐出内核重新激活。
- 内核新增 `packages/dsh-kernel/src/skills.ts`：`KernelSkillRuntime` 在 agent 作用域注册 provider，`SkillToolExecHost` 只处理 `skill` 工具并校验名称/取消，输出 `{name,version,checksum,content}`；`host.ts` 按会话安装技能并随 `evict` 释放，`composition.ts` 挂载 `SkillRegistry`。
- 控制面：`skillPort` 走治理域目录/加载，`toolProvider` 按会话追加 `skill` 描述符，`resolveToolRoute` 对 `skill` 走进程内执行宿主；`declareTool` 支持创建后挂载；`onSessionsInvalidated` 逐出内核；`POBUDDY_SKILL_ALLOW_SCRIPTS` 控制脚本类技能登记（默认 0）。
- 端侧：新增 `/app/api/resources`、资源详情/挂载/卸载路由与技能页（搜索、全部/已挂载、详情、挂载到已有/新会话、卸载）；会话详情侧栏展示已挂载资源与 `upgradeAvailable`；静态资源白名单补 `js/views/skills.js`。
- 管理台：共享资源页拆分「技能包台账」与「其他资源」，新增登记技能包、发布新版本、回滚、校验、编辑授权/调用方式与详情（版本历史、正文预览）。
- 依赖面：`pnpm check:dsh` 新增 `@deepseek-ai/dsh-skill` 断言（`SkillRegistry`/`SkillError`/`isSkillName`/`renderSkillContent`）。
- 用例：`tests/e2e/skills.test.ts`（5：登记→发布→挂载→加载、团队授权、升级确认与锁定/最新、创建后挂载/卸载、脚本拒绝与未挂载）、`packages/governance/src/skill-package.test.ts`（8）、`packages/dsh-kernel/src/skills.test.ts`（4）、`packages/governance/src/service.test.ts`（新增 5 个技能用例，含通用登记拒绝技能包）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 208 passed / 3 skipped；`pnpm check:dsh` 通过；`pnpm verify:m1` 19 项全 PASS（新增 `S1–S7` 行）。
- 记录：S 组 7/7 done（累计 19/31）；X3 技能口径已同步；G2a 仍待补，S7 容器沙箱留待 G2 扩展。

### 2026-12-26 · E1–E8 交付（专家 / 自定义 Agent）

- 协议与 Document：新增 `EXPERT_*` 错误码；`SessionDocument.expert = {id,version}`，`createDocument({expert})` 在创建会话时写入绑定。
- 治理域：新增 `AgentProfile` / `ExpertConfig` / `ExpertVersion` / `ExpertStats` 等类型与 `experts:read|write|publish` 权限位；`GovernanceSnapshot.experts` 缺字段按空数组迁移；服务层实现 CRUD、发布（不可变版本）、下架、删除限制、授权（全员/成员/团队）、排序/推荐、端侧目录与详情、`resolveExpertForSession` / `bindExpertOnCreate` / `sessionExpertRef`、草稿生成与端侧草稿编辑。
- 控制面：`/app/api/experts`（列表/详情/生成草稿/创建/编辑）与会话创建 `expertId`（模型可省略，专家技能与工具合并、系统提示写入 AgentConfig）；`/admin/api/experts` 全部管理端路由；治理域注入工具目录供发布校验与表单候选。
- 内核：`host.ts` 通过 `systemPrompt.section` 追加专家提示（order 100，不插值），随会话逐出释放。
- 端侧：新增专家页（广场/我的、领域与关键词筛选、分页、详情、使用专家建会话、描述→生成→预览→保存草稿）；删除占位页并登记 `js/views/experts.js` 与向导样式。
- 管理台：新增第 14 个板块「专家 / Agent」（清单、创建/编辑、发布/下架、授权、排序、删除、版本历史）。
- 种子：三个演示专家（治安态势全员、案件办理指定成员、公文起草仅归属人 + `document-outline` 技能）。
- 用例：`tests/e2e/experts.test.ts`（4）、`packages/governance/src/service.test.ts` 专家段（6）；`pnpm verify:m1` 增至 20 项（新增 `E1–E8` 行）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 218 passed / 3 skipped；`pnpm check:dsh` 通过；`pnpm verify:m1` 20 项全 PASS。
- 记录：E 组 8/8 done（累计 29/31）；X1 管理台 14 板块、X3 专家口径已同步；余 G2a 与 X2。

### 2026-12-27 · O 组迁出（产物与 Office 文档套件）

- O1–O4 全部移出本文件，改由 [`TODO-office.md`](TODO-office.md) 跟踪；原 §7a 整节删除，§2 汇总调整为 31 项 / 24.5–33.5 pw / 29 done。
- 迁出时按代码复核补入三项缺口：O3 拆为 O3a（Spec 持久化 + `office.inspect`/`office.list` + `office.revise` + 版本徽标）与 O3b（DOCX/XLSX、chart/image、DLP）；新增 O5 契约补章；新增改稿语义边界（Spec 级重编译，本地手改不回流）。
- O1 交付记录（Artifact Store、票据、产物卡、`artifact.download` 审计、`tests/e2e/artifacts.test.ts`）随之迁到新文件 §3。
- 本文件此后只维护 G/M/E/S/X；O 项状态变化不再在此登记。

### 2026-12-27 · X2 交付（四维配额出口强制）

- 治理域：`GatewayConfigSnapshot` 新增 `quotas`，`gatewayConfig()` 输出 `state.quotas` 并把配额纳入 etag；`QuotaGovernor` 导出 `selectQuotaPolicy`、新增 `adjust()` 结算实际用量，`QuotaDecision.dimension` 标明命中维度；`queue` 仅限并发维度，token 超限始终 `reject-429`。
- 网关：目录快照携带配额（静态/HTTP 两种来源，旧控制面缺字段按未配置兼容）；`/v1/stream` 请求前按 session > member > model > org 预检（估算输入 + 当前并发），结束后按上游 `usage` 结算差额；超限返回 429 + `retry-after` 与 `QUOTA_EXCEEDED` 错误帧；`onExceed: 'queue'` 只在并发维度做有界排队；`/healthz` 暴露配额条数。
- 内核：`GatewayRequest` 带 `sessionId` 与 `userId`；`DshKernelHost` 维护会话归属映射并按会话解析；控制面提交时传入 `document.owner`。
- 依赖面：新增 `@pobuddy/governance/quota` 子路径导出，网关只加载配额模块；`vitest`/`tsconfig` 增加对应别名。
- 用例：`tests/e2e/quota-gateway.test.ts`（4：身份注入、成员配额 429 + `retry-after` + 不调用上游、会话优先于成员、并发排队）、`packages/governance/src/quota.test.ts`（4）、`packages/dsh-kernel/src/host.test.ts` 新增身份用例；`pnpm verify:m1` 增至 22 项（新增 `X2` 行）。
- 校验：`pnpm typecheck` 通过；`pnpm test` 250 passed / 3 skipped；`pnpm check:dsh` 通过。
- 记录：X 组 3/3 done（累计 30/31）；X2 只覆盖 T8 的配额出口，模型短期票据仍留在 [`TODO.md`](TODO.md) T8；余 G2a。
