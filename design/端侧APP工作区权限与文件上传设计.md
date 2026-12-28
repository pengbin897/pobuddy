# 端侧 APP 工作区、权限模式与文件上传设计

> **状态**：设计稿（未实施）。本文只回答"怎么做、能不能复用 DSH、要拆哪些工作项"，不包含实现。
>
> **参考基线**：
> - 本仓：`apps/control-plane`、`packages/dsh-kernel`、`packages/governance`、`packages/client-app`（2026-12 当前代码）。
> - DSH：本地参考实现 `~/Projects/deepseek-harness`（`@deepseek-ai/dsh-*`，包与文档为 2026-09 快照）。包 API 可能随版本漂移，新增依赖后必须跑 `pnpm check:dsh`。
>
> **关联文档**：平台架构见 [`enterprise-agent-platform-on-dsh.md`](enterprise-agent-platform-on-dsh.md)；端侧契约见 [`端侧APP详细设计.md`](端侧APP详细设计.md)，本文是其第 2、4 章的落地补充；欠账口径见 [`TODO.md`](TODO.md) T6/T9。

## 0. 结论摘要

三项能力都不是纯前端改造：工作区要新增一个平台实体并绑定会话 `cwd`；权限模式要同时落到会话文档、治理门禁和内核工具链；文件上传要新增存储、解析与上下文装配。当前内核组合里**没有挂载任何工具**，所以权限模式在"执行面接线"完成前只能做到"可选择、可持久化、可审计、可展示"，不能宣称已拦截。

**DSH 复用结论（先看这张表）**

| 能力 | DSH 的机制 | 能否直接复用 | 本设计采用 |
|---|---|---|---|
| 工作区实体 | `dsh-workspace` 的 `ctx.workspaceRegistry`：稳定 id + canonical path + 有序会话账本，`delete` 只删注册 | **代码不复用，语义移植**。它依赖 `storageDomain` + `sessionPersistence`，记录落 DSH_HOME，与本仓 MySQL 多实例、单提交线存储模型冲突 | 自建 `WorkspaceStore`（memory/file/mysql），保留"id 不随路径变、路径 canonical、删注册不删目录/会话、创建会话后反向校验"四条不变量 |
| 工作区选择/创建 UI | `ui-workspace` + `directory-picker-native/browse`：侧栏分组、加/改名/排序/删除、新会话 hero 选择器 | **不直接复用**（React + Cordis 插件，本仓端侧是零构建 vanilla JS） | 按相同交互重写：Home 选择器、侧栏按工作区分组、新建/改名/删除对话框 |
| 权限模式 | `sandbox` 三模式 + `sandbox-policy` 会话覆盖 + `permission-presets` 预设表（sandbox+approval）+ `user-approval` | **执行面可直接组合**：`dsh-sandbox-policy`、`dsh-fs-sandbox`、`dsh-tool-fs`、`dsh-fs-observation-policy` 都是插件 seam；`permission-presets` 依赖 shell + approval，本阶段不满足 | 内核组合直接挂沙箱文件工具；预设表按 DSH 形状自建（两个预设）；策略来源改为会话文档，激活时 pin 成 `sandbox/mode` 事件 |
| 权限的"读"边界 | DSH 沙箱只约束写；`fs-sandbox` 读放行；bwrap 用 `--ro-bind / /` 只读挂整机 | **不能依赖**（企业多租户下读越界是真风险） | 新增 `tools/pre-execute` PEP：默认模式下读也只允许工作区 + 本会话附件视图；full-access 才放开 |
| 文件上传传输/生命周命 | `client-file-upload`：`application/octet-stream` + `sessionId`/`name`，staged receipt 在 prompt 准入时绑定；进度/取消；不支持断点续传 | **协议与生命周期语义可移植，代码不复用**（Host 半依赖 Connection/Typert，本仓没有） | 控制面新增流式上传路由 + `uploadId`，绑定/清理语义照抄；浏览器用 XHR 取进度 |
| 附件存储 | `attachment-local`：`<DSH_HOME>/attachments/v1`，content-addressed，图片校验/归一化，通用文件逐字节保存、无准入上限 | **不复用实现**（单机、无租户/配额/保留策略） | 自建 content-addressed store（`<dataDir>/uploads/v1`），加租户、配额、会话视图目录与 GC |
| 文本/Office/压缩包进模型 | `llm` 把 file block 投影成"只读路径句柄"，要求模型有文件工具；`office-to-pdf` 用 LibreOffice 产 PDF；`skill-office` 的 Python 检查器能纯标准库抽 OOXML 文本；压缩包无内置解包 | **不能照搬**（本仓当前无工具；LibreOffice 太重；压缩包无实现） | 控制面做**服务端提取**：文本解码、OOXML 抽文本、zip/tar.gz 安全解包；提取结果按需内联或落 sidecar 供工具读取 |
| 图片进模型 | DSH 有 `ImageAttachmentRef`、图片归一化、按路由派生请求版本；`read_image` 需附件服务 + 视觉模型 | **语义可移植，代码不直接复用** | 模型目录新增 `supportsVision`；网关协议支持 image part；内核适配器把图片引用解析成 base64；无视觉能力时明确拒绝而不是假装看过 |
| 工具边界拦截 | `tools/pre-execute` waterfall 支持 `allow/deny/cancel/ask`，能拿到工具名、解析后参数与 `agent` | **直接使用** | 新增 `pobuddy-tool-policy` 插件挂在该 hook 上，做读写围栏、工具白名单、审计 |

**交付分两阶段**

| 阶段 | 范围 | 结果 | 估算 |
|---|---|---|---|
| A 数据与交互 | 工作区全链路、权限模式选择/持久化/审计、上传存储/提取/装配/UI | 用户可建/选工作区；可切换并看到权限模式；可上传四类文件并进入对话 | ≈ 40 人日 |
| B 执行面接线 | 内核挂 fs 工具与沙箱、`tools/pre-execute` PEP、切权生效、视觉模型 | 权限模式真正拦截 Agent 的文件操作；图片可进模型 | ≈ 14 人日 |

阶段 A 不改变"工具不执行"的现状，因此权限模式在 A 阶段必须显示"执行面未启用"，禁止用文案暗示已隔离。

---

## 1. 现状与差距

### 1.1 端侧

| 位置 | 现状 | 影响 |
|---|---|---|
| `packages/client-app/src/assets/js/ui/composer.js:47-53` | 附件、语音、技能、权限四个入口全部 `disabled`，标题写"尚未接入控制面" | 无上传、无权限选择 |
| `packages/client-app/src/assets/js/views/home.js:52-69` | 输入区固定 `workspaceLabel: '测试工作区'`；创建会话只传 `model` | 无法选工作区 |
| `packages/client-app/src/assets/js/app.js:424-436` | 侧栏只有一个硬编码的"测试工作区"分组 | 会话无法按工作区组织 |
| `packages/client-app/src/assets/js/views/session-detail.js:699-711` | 信息抽屉展示模型/放置/审计等级，无工作区与权限模式 | 会话事实不完整 |
| `packages/client-app/src/server.ts:23-42` | 静态资源白名单逐项登记 | 新增 JS 模块必须同步登记，否则 404 |
| `packages/client-app/src/server.ts:117-118` | CSP `img-src 'self' data:` | 图片预览用 `blob:` 会被拦，需要加 `blob:` |

### 1.2 控制面

| 位置 | 现状 | 影响 |
|---|---|---|
| `apps/control-plane/src/client-http.ts:108-122` | `/app/api/meta` 返回 `features: { attachments: false, execHost: false, approvals: false, multiUser: false }`，`workspaceLabel: '测试工作区'` | 端侧没有能力开关可依据 |
| `apps/control-plane/src/client-http.ts:144-163` | 创建会话只用 `model`/`title`，`cwd` 恒为 `options.workspace` | 无工作区实体 |
| `apps/control-plane/src/server.ts:186-203` | 端侧固定测试工作区，启动时 `mkdir` 一次 | 所有成员共用一个目录 |
| `apps/control-plane/src/attach.ts:256-269` | submit 帧只接受 `input.text` | 附件无处挂载 |
| `packages/protocol/src/document.ts:30-49` | `SessionDocument` 无 `workspaceId`、无权限模式 | 会话事实无法承载 |
| `packages/protocol/src/attach.ts:12-14` | `SubmissionInput` 只有 `text` | 同上 |
| `packages/protocol/src/entries.ts:17-23` | `user.message` 只有 `text`/`source` | 历史无法显示附件 |

### 1.3 内核与网关

| 位置 | 现状 | 影响 |
|---|---|---|
| `packages/dsh-kernel/src/composition.ts:56-72` | 只挂 `ToolsService` + `NativeToolRegistry`，没有 `fs`/`shell`/`sandbox` 任何 provider 或工具包 | 模型没有可调用工具，权限模式无处生效 |
| `packages/dsh-kernel/src/host.ts:129-152` | `agents.create({ meta: { cwd } })`，只传模型与 cwd | 没有权限模式、没有工具白名单 |
| `packages/dsh-kernel/src/gateway-adapter.ts:258-288` | 消息内容只取 `type === 'text'` 的块 | 图片/文件块会被丢弃 |
| `packages/protocol/src/gateway.ts:6-9` | `GatewayMessage.content: string` | 网关线协议是纯文本 |
| `packages/governance/src/types.ts:175-202` | 有 `ApprovalPolicy`、`HighCompliancePolicy`，没有"权限模式"维度 | 治理层无法按模式放行/拒绝 |

### 1.4 差距汇总

1. **工作区**：无实体、无 API、无会话绑定、无 UI、无存储；`cwd` 是进程级常量。
2. **权限模式**：无文档字段、无选择入口、无服务端校验、无执行面；内核没有任何工具与沙箱，`tools/pre-execute` 也没有策略插件。
3. **上传**：无存储、无路由、无类型识别、无提取、无上下文装配、无 UI；`features.attachments=false`。
4. **横切**：错误码、审计动作、`meta` 能力位、CSP、Docker 目录与配额都未准备。

---

## 2. DSH 参考实现与移植评估

### 2.1 工作区

DSH 的实现要点（`docs/subsystems/workspace.md`、`packages/workspace/workspace/src/types.ts`、`packages/api/workspace-controller/README.md`、`packages/api/session-controller/src/commands.ts`）：

1. **身份与路径分离**：`WorkspaceId` 是生成的 uuid，永不复用路径；路径在创建时经 `fs.realpath` 规范化（尾斜杠、`..`、符号链接都解析），之后不再改写。
2. **唯一性**：同一 canonical path 只允许一条记录；同标题允许多条。
3. **会话归属双校验**：工作区保存有序 `sessionIds`，但成员资格要求"id 在账本里 **且** 会话头 `SessionHeader.cwd` 的 canonical 值等于工作区路径"；一个会话结构上最多属于一个工作区。
4. **创建时序**：API Gateway 先从所选工作区解析 `cwd`，创建会话让 cwd 落进不可变的 `SessionHeader`，再 `attachSession` 反向校验；工作区注册本身不创建会话。
5. **删除只删注册**：`delete(id)` 只移除记录、排序项与会话账本，不删目录、不删用户文件、不删会话日志；会话变成 Ungrouped。
6. **首次启动引导**：从持久化的会话头按 cwd 分组补建工作区，只读 `id/cwd/createdAt`，不读事件体；只执行一次。
7. **目录选择**：`directory-picker-native` 调系统选择器，`directory-picker-browse` 提供应用内浏览与"新建子目录"；UI 只有在 picker 被组合时才显示"添加工作区"。
8. **客户端模型**：Host 提供 `follow()` 全量基线 + upsert/remove/order 增量；Client 处理流与 unary 的竞态，删除标记防止延迟数据复活。

**移植判断**

| 维度 | 结论 |
|---|---|
| 存储实现 | 不复用。`dsh-workspace` 需要 `storageDomain` 与 `sessionPersistence`，记录落 DSH_HOME 的 domain KV；本仓会话日志在 MySQL，工作区必须同库才能多实例一致 |
| 语义 | 移植。保留稳定 id、canonical path、cwd 双校验、删注册不删数据、按路径去重 |
| 会话创建时序 | 移植。先解析工作区路径 → 写入会话文档 → 反向校验路径一致 |
| 目录选择 | 阶段 1 不移植系统选择器。端侧连的是服务端，服务端工作区应在受控根目录下创建；设备本地工作区到阶段 2 再引入 picker |
| UI | 重写。交互结构（侧栏分组、showing more、删除保留会话）可照搬，代码不可照搬 |

**本设计的简化**：不维护工作区侧的有序 `sessionIds` 账本，改为会话文档上的不可变 `workspaceId` 作为唯一归属，工作区列表按 `workspaceId` 反查会话。DSH 需要双账本是因为它的 session header 是唯一真源；本仓的 `SessionDocument` 已经是 CAS 保护的权威文档，`workspaceId` 与 `agent.cwd` 在创建时一次写入、之后不可变，因此不需要第二份账本。读取时仍校验 `workspace.path === document.agent.cwd`，不一致就按"损坏"处理，不静默归组。

### 2.2 权限模式

DSH 的实现要点（`docs/subsystems/sandbox.md`、`docs/subsystems/permission-presets.md`、`docs/subsystems/approval.md`）：

1. **模式词汇**：`read-only` / `workspace-write` / `danger-full-access`。只约束文件效果；网络与进程可见性不在这套词汇里。`danger-full-access` 的消费者不调用 `ctx.sandbox`，直接 spawn 原 argv。
2. **每次调用解析策略**：`ctx.sandboxPolicy.resolve({ session, mode? })`，优先级为"显式批准的 per-call 模式 > 会话覆盖 > 部署默认"；工作区根来自会话不可变 `cwd`。
3. **会话覆盖是日志事件**：`setSandboxMode(session, mode)` 追加一条 `sandbox/mode` 事件；投影 key 为 `sandboxMode`；`effective = fold(events) ?? deployment default`，重启靠回放恢复，两个会话互不影响。
4. **写围栏**：`fs-sandbox` 在 `writeText`/`editText` 上按模式拒绝；`workspace-write` 允许工作区与平台临时目录；`danger-full-access` 直接委托；拒绝码 `FS_SANDBOX_DENIED`，工具层给模型"同轮可申请更宽模式"的提示。
5. **读不设防**：`fs-sandbox` 的读、列目录、元数据与 `fs-local` 完全一致；`sandbox-local` 的 bwrap profile 是 `--ro-bind / /`（`packages/sandbox/sandbox-local/src/profiles.ts:17`），整机可读，只把工作区改成可写绑定。
6. **预设**：`permission-presets` 把 sandbox + approval 打包成命名预设；默认表是 `workspace-write`（`workspace-write` + `ask`）与 `danger-full-access`（`danger-full-access` + `never`）。切换写 `permission/preset`，只写真正变化的 knob；当前值来自 `permissions` 投影；不匹配任何预设时派生为 `custom`（只能显示，不能选）。
7. **审批**：`ApprovalPolicy` 只有 `ask` / `never`。`ask` 交给 answerer 链，没有 answerer 时落到 `unavailable`，调用方按拒绝处理；`never` 直接拒绝且不派发。也就是说，**没有审批通道时，`ask` 是 fail-closed 的**。
8. **工具边界**：`packages/core/tools/src/index.ts` 的 `tools/pre-execute` 是 waterfall，决策为 `allow | deny | cancel | ask`，入参有工具名、解析后参数与 `exec.agent`；`ask` 在缺少审批支持时降级为拒绝。
9. **UI**：`ui-permission-presets` 有"设置里的未来会话默认值"和"当前会话 `/permission` 选择器"；Full access 需要单独的风险确认，Auto 带 `EXP` 徽标。

**移植判断**

| 维度 | 结论 |
|---|---|
| 沙箱与文件工具 | 直接组合 `dsh-sandbox-policy` + `dsh-fs-sandbox` + `dsh-tool-fs` + `dsh-fs-observation-policy`。`fs-sandbox` 是可信代码里的路径围栏，不依赖 bwrap，Docker 里可用 |
| 会话覆盖 | 复用 `sandbox/mode` 事件与 `sandboxMode` 投影；但**外部真源改成会话文档**，激活时把文档值 pin 进内核，切权时再写事件 |
| 预设服务 | 阶段 1 不挂 `dsh-permission-presets`（它要求 confining shell + approval）。按它的 `PresetSpec` 形状自建两行映射，等 shell/approval 就绪再换回服务 |
| 审批 | 本阶段不挂 `dsh-user-approval`，没有审批卡；默认模式的越界写直接拒绝，不做 `ask`。模型侧文案明确"不能申请临时放宽" |
| 读边界 | DSH 不提供，必须补。用 `tools/pre-execute` 做 PEP，而不是改 fs provider；这样写围栏仍由 `fs-sandbox` 兜底，读围栏由 PEP 负责 |
| 网络 | 不在这套词汇里。出口仍由模型网关、DLP 与容器 egress 策略控制，权限模式不改变网络边界 |

**为什么用 `tools/pre-execute` 而不是自己写 fs provider**：`ctx.fs` 是单实现 seam，包一层会与 `fs-sandbox` 竞争注册；而工具边界天然能拿到工具名与参数，还能顺带执行 `AgentConfig.tools` 白名单（当前 `agent.tools` 只被治理用来判断 `supportsTools`，没有真正限制工具）。代价是 PEP 需要按工具名解析路径参数，新增工具时要补规则；用一张显式规则表处理，未知工具在默认模式下拒绝。

### 2.3 文件上传

DSH 的实现要点（`docs/subsystems/attachment.md`、`packages/attachment/attachment-local/README.md`、`packages/client/file-upload/README.md`、`packages/api/session-controller/src/commands.ts`、`packages/llm/llm/src/content.ts`）：

1. **引用与字节分离**：会话事件/模型消息只带 `ImageAttachmentRef` / `FileAttachmentRef`（`attachmentId`、`mediaType`、`bytes`、`name` 等），不带 base64、临时路径或对象 URL。
2. **content-addressed 存储**：本地后端存到 `<DSH_HOME>/attachments/v1`，相同字节只存一次；写入走 fsync 链，"文件存在"不等于"目录项已落盘"。
3. **图片有准入上限**：单图 20 MiB、单消息 20 张、合计 200 MiB、64MP、单边 8192；归一化后长边 2048、编码 4 MiB；只接受 PNG/JPEG/WebP/GIF。
4. **通用文件逐字节保存**：不解析、不改写、**没有准入上限**；读取按分块流式校验。
5. **上传通道**：浏览器 `POST` 原始字节，`content-type: application/octet-stream`，`sessionId` 与 `name` 在 query；Blob 走 Worker 里的 XHR 拿进度，流走 Fetch；取消即中止；不支持断点续传。
6. **staged receipt**：上传完成先拿一个 receipt，绑定到接收它的 Agent/Session；prompt 准入时解析 receipt，交付事务成功才提交绑定，队列/历史观察后回收。这样 wire 调用方不能引用自己没上传的附件。
7. **模型侧投影**：DSH 的 LLM 层**无条件**把 file block 替换成句柄文本：`[... verbatim read-only copy saved at "<path>". Read that path with your file tools ...]`；能解析路径就指路，不能就明确说"当前执行环境无法读取"。图片按路由派生请求版本，文本模型收到占位说明。
8. **UI**：草稿附件一条横向 rail（图片 64px 方形、通用文件 240×64 卡片）、全屏拖拽提示、上传中 spinner/字节进度、失败重试、历史消息里的图片画廊与 lightbox。
9. **预览**：`workspace-files` 提供分页文本（5000 行/2 MiB）、完整字节（32 MiB）、目录列表（2000 项）；`ui-sidebar-documentpreview` 用 `office-to-pdf`（LibreOffice kit，native/WASM）把 Office 转 PDF 预览。
10. **Office 文本能力**：`office-to-pdf` 只产 PDF，不做文本抽取；`skill-office/assets/scripts/check_office.py` 用 Python 标准库（`zipfile` + `ElementTree`）抽取 DOCX/PPTX/XLSX 文本，用于结构校验，不是通用转换器；压缩包没有内置解包器，靠 shell 工具。

**移植判断**

| 维度 | 结论 |
|---|---|
| 引用/元数据形状 | 移植。沿用 `FileAttachmentRef`/`ImageAttachmentRef` 的字段语义（本仓自定义同名类型，不 import dsh 包） |
| 存储 | 语义移植，实现自建。需要租户、会话、配额、保留期、去重与 GC，DSH 单机 store 不满足 |
| 上传协议 | 移植。`octet-stream` + `sessionId`/`name` + receipt 生命周期；本仓加 `uploadId` 与幂等 |
| 模型读取方式 | **不照搬路径句柄**。本仓当前无文件工具，且 Office/压缩包需要结构化提取；改为控制面服务端提取 + 有界内联，提取产物同时落 sidecar 供阶段 B 的工具读取 |
| 图片 | 移植"先校验再引用"的思路，但不做归一化（避免引入 sharp 原生依赖）；直接按原字节进网关，尺寸/字节超限拒绝 |
| Office 预览 | 不采用 LibreOffice。阶段 1 用 OOXML 文本抽取 + 原文件下载；PDF 预览列为后续 |
| 客户端组件 | 不移植。按现有 vanilla JS + `el()`/`icon()` 体系重写 rail、进度、卡片与预览 |

### 2.4 复用矩阵（一句话版）

- **直接组合**：`dsh-sandbox-policy`、`dsh-fs-sandbox`、`dsh-tool-fs`、`dsh-fs-observation-policy`、`tools/pre-execute`。`dsh-tool-fs-search` 首版不挂（见 §5.4）。
- **移植语义**：workspace registry、permission presets、attachment refs / staged receipt / content-addressed store。
- **明确不用**：`dsh-workspace` 存储、`dsh-attachment-local`、`dsh-client-*` UI、`dsh-office-to-pdf`、`dsh-permission-presets`（阶段 1）、`dsh-user-approval`（无审批通道）。

---

## 3. 总体设计

### 3.1 设计原则

1. **服务端是唯一裁决者**：工作区归属、权限模式、上传类型/大小/提取结果都由控制面判定；端侧只做预检与展示。
2. **文档是配置真源**：权限模式与工作区写在 `SessionDocument`，不另建并行配置表；内核的 `sandbox/mode` 事件只是执行面的物化，激活时从文档 pin。
3. **失败关闭**：未知工具、未知路径、无法解析的文档、压缩包超限、无视觉能力的图片，一律拒绝并给稳定错误码，不静默降级。
4. **内容和引用分离**：附件事件只存引用与元数据；提取文本按 `digest + extractVersion` 不可变，既不进主日志，也不因重放而漂移。
5. **不伪造能力**：执行面未接线时，权限模式显示"未生效"；模型无视觉能力时，图片入口直接禁用；不写"已隔离"这类无法兑现的文案。

### 3.2 组件与数据流

```
端侧（vanilla JS，/app）
  ├─ 工作区选择器 / 新建对话框 ─┐
  ├─ 权限模式 chip + 确认对话框 ─┤ HTTP（x-pobuddy-user）
  └─ 附件 rail（XHR 进度/取消） ─┤
                                 ▼
控制面 /app/api
  ├─ WorkspaceService ── WorkspaceStore（memory | file | mysql）
  ├─ SessionService  ── SessionDocument（workspaceId / permissionMode）
  ├─ PermissionService ── Governance Guard（模式准入）+ 审计
  ├─ UploadService ── UploadStore（content-addressed）+ Ingest（text/image/ooxml/archive）
  └─ Submit 装配 ── DshKernelHost ── DSH kernel
                                   ├─ fs tools（首版 read/write/edit；glob/grep 不挂）
                                   ├─ fs-sandbox（写围栏）
                                   ├─ pobuddy-tool-policy（tools/pre-execute：读围栏/白名单/审计）
                                   └─ GatewayLlmAdapter ── 模型网关（文本 + 可选图片）
```

### 3.3 目录与存储布局

```
$POBUDDY_DATA_DIR/
├── kernel-sessions/                 # 现有：DSH JSONL
├── admin/                           # 现有：治理台账与密钥
├── workspaces/                      # 新增：server-scope 工作区根
│   └── <memberId>/
│       └── ws-<uuid>/               # 会话 cwd；目录名不含用户输入
└── uploads/v1/                      # 新增：附件根
    ├── objects/<aa>/<sha256>        # 权威对象，逐字节
    ├── extracted/<sha256>-<v>.md    # 提取产物，不可变
    └── views/<sessionId>/<uploadId>/<name>  # 会话视图（硬链接/复制），只读
```

- Docker 已有 `pobuddy-data:/data` 命名卷，`workspaces` 与 `uploads` 都落在其中，不需要新增卷；`Dockerfile` 的 `chown node:node /data` 已覆盖。
- `views/` 用硬链接（同一文件系统）避免复制；跨设备时退化为复制。视图文件名做 basename 清洗，重名加序号。
- 上传根是**全局禁区**：PEP 只允许读当前会话的 `views/<sessionId>`，不允许读 `objects/` 或其他会话视图，full-access 也不例外。

### 3.4 新增包与改动面

| 位置 | 变更 |
|---|---|
| `packages/protocol` | `WorkspaceId`、`Workspace`、`PermissionMode`、`UploadId`；`SessionDocument` 加字段；`SubmissionInput` 加 `uploadIds`；`user.message` 加 `attachments`；新错误码；网关内容 union |
| `packages/workspaces`（新） | `WorkspaceStore` 契约 + memory/file/mysql 后端；路径 canonical 与归属校验 |
| `packages/attachments`（新） | `UploadStore`、类型探测、提取器（text/ooxml/archive）、上下文装配、GC |
| `packages/dsh-kernel` | 组合里挂 fs 工具与沙箱；`ensureSession` 接收 `permissionMode` 并 pin；新增 `tool-policy` 插件；adapter 支持图片 |
| `packages/governance` | `PermissionPolicy` 与 `ControlGuard` 扩展；审计动作；管理端策略只读/编辑（阶段 A 可先只读） |
| `apps/control-plane` | `/app/api` 工作区、权限、上传、提交装配；`meta` 能力位与 limits |
| `packages/client-app` | 工作区选择/分组、权限 chip/确认、附件 rail/预览；新增 JS 文件要进 `ASSET_FILES`；CSP 加 `blob:` |
| `apps/model-gateway` | `GatewayMessage.content` 支持 part 数组；上游映射 image part；token 估算 |
| `docker-compose.yml` / `.env.example` | `POBUDDY_WORKSPACE_ROOT`、`POBUDDY_UPLOAD_ROOT`、上传/提取上限；默认值落在 `/data` 下 |

---

## 4. 工作区

### 4.1 数据模型

```ts
type WorkspaceId = string // ws-<uuid>，创建后不变

interface Workspace {
  readonly id: WorkspaceId
  readonly owner: string            // memberId
  readonly name: string             // 展示名，允许重名
  readonly kind: 'default' | 'custom'
  readonly scope: 'server' | 'device' // 阶段 1 只实现 server
  readonly path: string             // server-scope：canonical 绝对路径；不下发端侧
  readonly deviceId?: string        // 阶段 2：设备工作区
  readonly status: 'active' | 'deleted'
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt?: string
}
```

会话文档新增：

```ts
interface SessionDocument {
  // ...现有字段
  readonly workspaceId?: WorkspaceId
  readonly permissionMode: PermissionMode // 新会话必填，默认 'default'
}
```

`ClientSessionSummary` 增加 `workspaceId: string | null`、`workspaceName: string | null`、`permissionMode`、`permissionLabel`、`permissionEnforced: boolean`。

### 4.2 不变量

1. **路径不可变**：`workspaceId` 与 `agent.cwd` 在会话创建后不可修改；没有更新 API，fork 复制。
2. **归属一致**：读会话时若 `workspace.path !== document.agent.cwd`，视为损坏，工作区按 `null` 投影，不静默归组。
3. **服务端根约束**：server-scope 路径必须是 `POBUDDY_WORKSPACE_ROOT/<memberId>/ws-<uuid>` 的 canonical 结果；不接受客户端传路径。
4. **删除只删注册**：`status='deleted'`，目录与会话都保留；端侧把该工作区下的会话投影为"未分组"（读时归一，不改文档）。
5. **默认工作区幂等**：同一成员最多一个 `kind='default'` 且 `status='active'` 的记录；并发创建靠唯一约束兜底。
6. **成员隔离**：列表、改名、删除、创建会话都按 owner 过滤；他人工作区一律"不存在"。

### 4.3 存储

`WorkspaceStore` 契约：

```ts
interface WorkspaceStore {
  list(owner: string, options?: { includeDeleted?: boolean }): Promise<Workspace[]>
  get(id: WorkspaceId): Promise<Workspace | null>
  findByPath(owner: string, canonicalPath: string): Promise<Workspace | null>
  create(input: NewWorkspace): Promise<Workspace>
  rename(id: WorkspaceId, name: string, now: string): Promise<Workspace>
  softDelete(id: WorkspaceId, now: string): Promise<void>
  ensureDefault(owner: string, path: string, now: string): Promise<Workspace>
}
```

- **memory**：`Map`，测试与无 `dataDir` 模式。
- **file**：`<dataDir>/workspaces.json`，临时文件 + `rename` 原子替换；进程内串行化写。
- **mysql**：新表 `pobuddy_workspace`：

```sql
CREATE TABLE IF NOT EXISTS pobuddy_workspace (
  id VARCHAR(64) PRIMARY KEY,
  owner VARCHAR(191) NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  scope VARCHAR(16) NOT NULL,
  path VARCHAR(1024) NOT NULL,
  device_id VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  deleted_at DATETIME(3) NULL,
  UNIQUE KEY uq_owner_path (owner, path),
  KEY idx_owner_status (owner, status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
```

- 默认工作区唯一性：MySQL 用 `UNIQUE(owner, kind)`（只对 `kind='default'` 生效需要生成列或应用层事务；实现时用"先查后插 + 唯一索引 `(owner, kind)`，custom 用随机 kind 后缀"的简化方案，或加 `is_default` 列并建唯一索引）。
- 路径 canonical：创建时 `mkdir({recursive:true})` → `realpath` → 校验前缀是 root canonical → 存储；`status` 查询用 `stat`，失败标 `missing`（读时计算，不落库）。
- 多实例：工作区记录共享 MySQL，但目录必须共享卷；阶段 1 部署为单控制面，多副本需要 NFS/共享卷，见 §9。

### 4.4 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/app/api/workspaces` | 当前成员的工作区列表（含 `sessionCount`、`lastActiveAt`、`status`） |
| POST | `/app/api/workspaces` | `{ name?: string }`，创建并返回；名称缺省 `未命名工作区` |
| PATCH | `/app/api/workspaces/:id` | `{ name }` 改名 |
| DELETE | `/app/api/workspaces/:id` | 软删除；不影响目录与会话 |
| GET | `/app/api/workspaces/:id/sessions` | 可选：该工作区的会话摘要（阶段 1 可先由 `/sessions` 客户端分组） |

创建响应：

```json
{
  "id": "ws-7f4c...",
  "name": "合同审查",
  "kind": "custom",
  "scope": "server",
  "status": "ok",
  "sessionCount": 0,
  "lastActiveAt": null,
  "createdAt": "2026-12-28T10:00:00.000Z",
  "updatedAt": "2026-12-28T10:00:00.000Z"
}
```

- 不返回 `path`；`locationLabel` 固定为"平台工作区"（阶段 2 设备工作区再返回设备名）。
- 名称校验：trim、去控制字符、1–40 字符、允许中文与空格；重名允许。
- 配额：每成员 50 个 active 工作区；超出 `WORKSPACE_LIMIT_EXCEEDED` 409。
- 名字不参与目录名，目录名恒为 `ws-<uuid>`，从根上消除路径穿越与重名冲突。
- 创建时 `mkdir` 失败（磁盘满/权限）返回 `WORKSPACE_PATH_UNAVAILABLE` 503。
- 删除后列表默认不再返回；`includeDeleted=1` 仅在管理端使用（阶段 1 不开放）。

### 4.5 会话集成

创建会话（`POST /app/api/sessions`）新增：

```ts
interface CreateSessionBody {
  model: string
  title?: string
  workspaceId?: string          // 省略时使用/创建默认工作区
  permissionMode?: PermissionMode // 省略时 'default'
}
```

服务端时序：

1. 解析成员、校验只读与模型可见性（现有逻辑）。
2. 解析工作区：给了 `workspaceId` 就按 owner + active 查；没给就 `ensureDefault(owner)`（默认名"我的工作区"）。
3. 校验权限模式：`guard.assertSessionCreate({ owner, model, tools, executionMode, permissionMode })`。
4. `agent.cwd = workspace.path`；`tools` 按模型能力给默认列表（阶段 B 才真正挂工具，见 §5）。
5. `createDocument({ workspaceId, permissionMode, ... })` 落库。
6. 读回校验 `workspace.path === document.agent.cwd`；不一致按 500 处理（不应发生）。
7. 返回摘要，带 `workspaceId/workspaceName/permissionMode/permissionEnforced`。

- **未分组历史**：现有会话没有 `workspaceId`，不迁移；摘要投影为 `workspaceId=null`，端侧归入"未分组"。这与 DSH 的 Ungrouped 语义一致。
- **fork**：现有 `forkSession` 复制父文档，`workspaceId`、`permissionMode`、`agent.cwd` 自动继承；fork 后仍受同一工作区路径约束。
- **删除工作区后**：已存在会话仍可继续（cwd 与文档都在），摘要投影为未分组；新会话不能选它。
- **目录被删**：server-scope 在创建会话时 `mkdir({recursive:true})` 重建空目录并记审计；不阻断用户。

### 4.6 端侧交互

**Home（新建会话）**

- 输入区 footer 的固定"测试工作区"chip 改为按钮：文件夹图标 + 当前工作区名 + 下拉箭头。
- 菜单：搜索框、最近使用列表、"新建工作区…"、底部说明"工作区决定 Agent 的默认读写范围"。
- 新建对话框：名称输入 + 创建；创建后自动选中，焦点回到输入框；失败在对话框内展示错误，不清空草稿。
- 首次进入且列表为空：显示"将自动创建 我的工作区"，不阻塞发送；首次创建会话时服务端落默认工作区。
- 选择只影响本次新建；不持久化为全局默认（避免"以为切了工作区"的误解）。

**会话详情**

- 信息抽屉新增"工作区"行（名称 + "平台工作区"），不可改。
- 输入区 footer 显示工作区名（只读，点击提示"工作区在创建后不可更换；如需更换请新建会话"）。
- 侧栏新增按工作区分组：组头文件夹图标 + 名称 + 会话数 + 折叠；"未分组""归档"各成一组；重命名后组头即时更新。

**工作区管理**

- 侧栏组头右键/更多菜单：重命名、删除（二次确认文案："只移除分组，不删除目录与会话"）。
- 删除后该组消失，其会话进入"未分组"。
- 空工作区显示"暂无会话"；加载失败与空态分开，提供重试。

### 4.7 状态与错误

| 场景 | HTTP | 错误码 | 端侧文案/动作 |
|---|---|---|---|
| 工作区不存在/他人 | 404 | `WORKSPACE_NOT_FOUND` | "工作区不存在或无权访问"；刷新列表 |
| 名称非法 | 400 | `WORKSPACE_NAME_INVALID` | 就地提示长度/字符要求 |
| 超出数量 | 409 | `WORKSPACE_LIMIT_EXCEEDED` | "最多 50 个工作区，请先删除不用的" |
| 目录不可用 | 503 | `WORKSPACE_PATH_UNAVAILABLE` | "工作区目录暂不可用，请重试或联系管理员" |
| 已删除 | 409 | `WORKSPACE_DELETED` | "工作区已删除，请选择其他工作区" |
| 只读降级 | 503 | `ADMIN_READ_ONLY` | 沿用现有横幅 |

### 4.8 安全

- 目录名不使用用户输入；成员目录名用 memberId 的严格白名单（不匹配则用 sha256 前 16 位）。
- canonical 后必须仍在前缀内，防止符号链接把工作区指到 `/etc`。
- 响应不返回路径；日志只记录 `workspaceId`、成员与操作，不记录绝对路径。
- 删除是软删除；没有"清空目录"入口，避免误删用户数据。
- 端侧不缓存工作区路径；只缓存名称与 id，登出清空。

### 4.9 验收

1. 成员 A 创建 3 个工作区，成员 B 看不到、改不了、删不了；A 的会话 cwd 分别落在各自目录。
2. 同名工作区可创建，目录不冲突；工作区名含 `../`、`/`、控制字符时只影响展示名，不产生路径穿越。
3. 删除工作区后目录仍在、会话仍可打开与提交；列表显示"未分组"。
4. 未带 `workspaceId` 创建会话自动产出默认工作区；并发两次只产生一个默认工作区。
5. 旧会话（无 `workspaceId`）正常打开、提交、归档，列表归入"未分组"。
6. MySQL 双实例下工作区列表一致（共享库）；目录存在性检查不因另一实例的临时状态误报。
7. `pnpm typecheck`、`pnpm test`、`pnpm verify:m1` 全绿。

---

## 5. 权限模式

### 5.1 预设表

对用户只暴露两个模式，内部映射到 DSH 的 sandbox/approval 组合：

| 预设 id | 端侧名称 | sandbox | approval | 读边界 | 写边界 | 说明 |
|---|---|---|---|---|---|---|
| `default` | 默认权限 | `workspace-write` | `ask` | 仅会话工作区 + 本会话附件视图 | 仅会话工作区 | 越界读写拒绝；没有审批通道，`ask` 按拒绝处理，模型不能申请临时放宽 |
| `full-access` | 完全控制权限 | `danger-full-access` | `never` | 除附件根外的本机文件 | 除附件根外的本机文件 | 需显式风险确认；受治理策略限制；不等同 root，只到控制面进程用户权限 |

- 不提供 `read-only` 第三模式（DSH 有，但产品需求只要两种）；后续可加，预设表预留扩展。
- `approval: 'ask'` 是为将来审批接线留的语义；阶段 B 没有 `dsh-user-approval`，`fs-sandbox` 不依赖 approval，`tool-fs` 的 escalation 由 PEP 直接拒绝。
- `permissionMode` 是预设 id；`sandbox`/`approval` 是派生值，不在文档里存两份。

### 5.2 数据模型与真源

```ts
type PermissionMode = 'default' | 'full-access'

interface SessionDocument {
  readonly permissionMode: PermissionMode
  // ...
}
```

- **文档是真源**：创建时写入；切权通过 CAS 更新文档。
- **内核物化**：`DshKernelHost.ensureSession` 在建好 agent 后读取 `document.permissionMode`，映射为 `SandboxMode`；用 `ctx.sandboxPolicy.overrideOf(session)` 比较，不同才 `setSandboxMode(session, mode)` 追加事件。这样重启回放、LRU 逐出后再激活都一致，且不会每次激活都堆事件。
- **切权**：`kernel.setPermissionMode(sessionId, mode)` 在活跃会话上追加 `sandbox/mode`；不在活跃时只改文档，下次激活 pin。
- **fork**：继承父文档的模式；fork 是"新会话"，UI 仍可改。
- **对外投影**：`permissionEnforced = 执行面已接线 && 当前工具集非空`；阶段 A 恒为 false，UI 显示"未生效（执行面未启用）"。

### 5.3 分层执法

| 层 | 位置 | 职责 | 失败行为 |
|---|---|---|---|
| 准入 | `ControlGuard.assertSessionCreate` / `assertPermissionChange` | 成员角色、合规等级、组织策略是否允许该模式 | 403 `PERMISSION_MODE_DENIED`，写 `boundary.denied` 审计 |
| 写围栏 | `dsh-fs-sandbox` | `workspace-write` 下写/改只允许工作区；`danger-full-access` 委托 | `FS_SANDBOX_DENIED`，工具层给模型可见错误 |
| 读写 PEP | `pobuddy-tool-policy`（`tools/pre-execute`） | 默认模式：读只允许工作区 + 本会话附件视图；写只允许工作区；工具白名单；审计 | `deny` + 稳定原因；无审批通道时不返回 `ask` |
| 审计 | 控制面 | 模式变更、拒绝、越界尝试 | 审计写失败不阻断执行，但记本地日志 |

**PEP 规则表**

| 工具 | 参数 | default | full-access |
|---|---|---|---|
| `read` / `read_image` | `file_path` | canonical 后必须在工作区或 `views/<sessionId>` 内 | 允许；`objects/`、其他会话 `views/`、`extracted/` 之外的附件根仍拒绝 |
| `write` / `edit` | `file_path` | 必须在工作区内；附件根一律拒绝 | 允许；附件根一律拒绝 |
| `glob` / `grep` | `path` / `cwd` | 解析后必须在工作区内 | 允许；不返回附件根其他会话内容（或允许读当前视图） |
| `bash`（未挂载） | `command` | 拒绝（命令无法可靠静态判定） | 允许（受 OS 沙箱与进程用户限制） |
| 其他未知工具 | — | 拒绝 | 允许（仅白名单内的已挂载工具会被调用） |

- 路径 canonical：先 `realpath`；目标不存在时 canonical 父目录再拼回末段，防止 `..` 与符号链接绕过。
- 相对路径以 `exec.agent.session.cwd` 为基准。
- `glob`/`grep` 行是预留规则：首版不挂这两个工具（§5.4），规则随工具一起启用；启用时即使起始路径在工作区内，若模式含 `../` 也先 canonical 再判定。
- PEP 同时校验 `SessionDocument.agent.tools`：不在白名单的已挂载工具直接拒绝，让 `agent.tools` 从"治理提示"变成"真实边界"。

**系统提示**：挂 `sandbox-policy` 后 DSH 已贡献 `sandbox:policy`；`pobuddy-tool-policy` 再补一段"默认模式只允许工作区内读写，越界会被拒绝，不能申请临时放宽；附件目录只读"。避免模型反复尝试越界。

### 5.4 执行面组合（阶段 B）

在 `packages/dsh-kernel/src/composition.ts` 追加（顺序按依赖）：

```ts
await plugin(SandboxPolicy, { mode: 'workspace-write' })
await plugin(SandboxedFileSystem, { cwd: options.workspaceRoot })
await plugin(FsObservationPolicy)
await plugin(ToolFs)
await plugin(PobuddyToolPolicy, {
  attachmentRoot: options.uploadRoot,
  audit: options.audit,
})
```

- `fs-sandbox` 只需要 `sandboxPolicy`，**不需要** `sandbox-local` / bwrap；纯文件工具在 Docker 默认权限下可用。
- 若阶段 2 挂 `bash`，才需要 `sandbox` + `sandbox-local`；容器缺 bwrap 时 `SandboxUnavailableError` 必须 fail-closed，不能悄悄无沙箱执行。
- `tool-fs` 的 `write`/`edit` 会 advertise `sandbox_permissions`；PEP 在默认模式下直接拒绝任何 escalation 请求，并把"不能临时放宽"写进错误文案。
- `read_image` 依赖 `ctx.attachments`；本设计不挂附件服务，图片走网关多模态，不注册 `read_image`（或注册但因无附件服务自动不出现）。
- `tool-fs-search` 首版**不挂**：它需要额外的 `ctx.subprocess` 后端与 `@vscode/ripgrep` 平台包，且读边界只能校验起始路径、无法约束命中结果；等镜像体积与 symlink/硬链接边界评估后再作为独立工作项引入。默认工具列表因此只有 `read/write/edit`。

### 5.5 治理与审计

新增 `PermissionPolicy`（治理快照的一部分）：

```ts
interface PermissionPolicy {
  readonly allowedModes: readonly PermissionMode[]      // 默认 ['default','full-access']
  readonly fullAccessMinRole: 'member' | 'admin' | 'owner' // 默认 'member'
  readonly denyFullAccessForHighCompliance: boolean     // 默认 true
  readonly updatedAt: string
}
```

- `assertSessionCreate`：`mode` 不在 `allowedModes` → 403；`complianceTier='high'` 且 `denyFullAccessForHighCompliance` → 403；角色不足 → 403。
- `assertPermissionChange(sessionId, mode)`：同上，并校验会话 owner/角色。
- 管理端"策略与 PEP"页增加只读展示（阶段 A）；编辑能力可作为后续，避免把后端字段藏在没有 UI 的地方。
- 审计动作：`session.permission.change`（old/new/actor/reason）、`session.permission.denied`、`tool.permission.denied`（工具名、模式、路径摘要，不记完整敏感路径）。
- `SessionAnnotation.complianceTier` 已有，直接复用；不需要新表。

### 5.6 API 与端侧

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/app/api/sessions` | body 增加 `permissionMode`；省略为 `default` |
| POST | `/app/api/sessions/:id/permission` | `{ mode, confirm?: boolean }`；`full-access` 必须 `confirm: true` |
| GET | `/app/api/sessions/:id` | 摘要带 `permissionMode`、`permissionLabel`、`permissionEnforced` |

切权响应返回更新后的摘要；`attach` 的 `welcome`/文档事件也会带新字段，端侧以摘要为准。

**UI**

- 输入区 chip：盾牌图标 + "默认权限" / "完全控制权限" + 下拉；`permissionEnforced=false` 时追加"未生效"小字，点开说明"当前版本不执行工具，模式将在执行面启用后生效"。
- 菜单：两项，带一句说明与风险图标；当前项打勾。
- 选择 `full-access`：弹出确认对话框，列出"可读写本机任意文件、可读取其他成员工作区（共享服务器时）、操作不可撤销"，勾选"我已了解风险"后确认；确认按钮文案"开启完全控制"。
- 选择 `default`：无需确认，立即生效。
- 运行中切权：允许；提示"下一次工具调用生效，正在进行的调用不受影响"。
- `viewer`/只读/归档：chip 禁用并说明原因。
- 会话信息抽屉新增"权限模式"行；侧栏 `full-access` 会话加红色/橙色盾牌角标，提升可见性。

### 5.7 失败与降级

| 场景 | 行为 |
|---|---|
| 治理不允许 full-access | 403，保留原模式；UI 说明"组织策略不允许" |
| 模式值非法 | 400 `PERMISSION_MODE_INVALID` |
| 未确认 full-access | 400 `PERMISSION_CONFIRM_REQUIRED` |
| 内核未接线（阶段 A） | 只更新文档；`permissionEnforced=false`，不宣称已拦截 |
| 沙箱后端不可用（阶段 B，挂 bash 时） | `SANDBOX_UNAVAILABLE`，拒绝工具调用，不回退无沙箱执行 |
| 切权时 turn 正在运行 | 文档立即更新；内核事件在下一个工具调用前生效；响应注明 |
| 文档更新 CAS 冲突 | 重读重试 3 次；仍失败返回 409 |

### 5.8 验收

1. 创建会话时选 `full-access` 且治理禁止 → 403，会话不创建；选 `default` 正常。
2. 切到 `full-access` 未带 `confirm` → 400；带确认 → 文档更新、审计有 `session.permission.change`、内核 `sandboxMode` 投影为 `danger-full-access`。
3. 阶段 B：默认模式下 Agent 写工作区外文件被 `FS_SANDBOX_DENIED`；读工作区外被 PEP 拒绝；`full-access` 下两者放行，但读其他会话附件视图仍被拒绝。
4. 重启控制面后，已切权会话的 `sandboxMode` 仍为新值（文档 + 事件双保险）。
5. LRU 逐出后重新激活，不重复追加相同 `sandbox/mode` 事件（用 `overrideOf` 比较）。
6. `agent.tools=[]` 的会话在 PEP 下没有任何工具可用，模型不产生工具调用。
7. 审计可按会话查到模式变更与拒绝记录；不含文件内容。

---

## 6. 文件上传

### 6.1 支持矩阵

| 类型 | 扩展名 | 识别 | 处理 | 默认上限 | 备注 |
|---|---|---|---|---|---|
| 文本 | `.txt .md .markdown .json .jsonl .csv .tsv .log .yaml .yml .xml .html .htm .ts .js .py .java .go .rs .sql .sh .ini .conf` | 魔数 + UTF-8/UTF-16 解码；NUL 视为二进制 | 解码、规范化换行、去控制字符；截断到字符上限 | 50 MiB / 20 万字符 | 不做 GBK 静默猜测；非 UTF-8 报"请另存为 UTF-8" |
| 图片 | `.png .jpg .jpeg .webp .gif` | 魔数 + 头部尺寸 | 校验尺寸/字节；有视觉能力的模型按 image part 发送；否则提交时拒绝 | 10 MiB / 单边 8192 / 40MP | 不归一化、不做 OCR、不转码 |
| Office（OOXML） | `.docx .xlsx .pptx`（含 `.docm/.xlsm/.pptm`） | ZIP 魔数 + `[Content_Types].xml` | 流式解 ZIP，按 OOXML 抽文本；宏不执行 | 50 MiB / 20 万字符 | 加密文档（OLE）拒绝；公式不求值 |
| Office（旧二进制） | `.doc .xls .ppt` | OLE 魔数 `D0 CF 11 E0` | 拒绝，提示另存为新格式 | — | LibreOffice 转换列为后续，不进本期 |
| 压缩包 | `.zip` | ZIP 魔数 | 安全解包到隔离临时目录，逐项路由到上面三类 | 100 MiB / 500 项 / 解压总量 200 MiB / 比率 100:1 | 不递归嵌套压缩包；跳过符号链接与目录 |
| 压缩包 | `.tar .tar.gz .tgz` | gzip/tar 头 | 同上 | 同上 | `.rar/.7z` 拒绝（无纯 JS 可靠实现） |
| 其他 | — | — | 拒绝 `UPLOAD_UNSUPPORTED_TYPE` | — | 不"先上传再失败" |

- 单条消息最多 10 个附件，合计 200 MiB；单成员配额默认 2 GiB。
- 扩展名只作提示，最终类型由服务端魔数判定；声明类型与检测不一致时以检测为准并记录 `declaredMime`。
- SVG 不接受为图片（可含脚本）；作为文本上传可以，但预览只按纯文本渲染。

### 6.2 存储与生命周期

```ts
type UploadId = string // up-<uuid>

type UploadKind = 'text' | 'image' | 'office' | 'archive' | 'unsupported'
type UploadState = 'staged' | 'bound' | 'rejected'

interface UploadRecord {
  readonly id: UploadId
  readonly sessionId: string
  readonly owner: string
  readonly digest: string          // sha256:<hex>
  readonly bytes: number
  readonly name: string            // 清洗后的文件名
  readonly mime: string
  readonly kind: UploadKind
  readonly state: UploadState
  readonly extract: {
    readonly status: 'ready' | 'failed' | 'skipped'
    readonly version: string       // 提取器版本，参与 replays 与缓存键
    readonly chars: number
    readonly error?: { code: string; message: string }
  }
  readonly createdAt: string
  readonly boundAt?: string
}
```

- **对象**：`objects/<aa>/<sha256>`，写入临时文件 → `fsync` → `rename` → `fsync` 目录；同一 digest 只写一次。
- **元数据**：memory/file/mysql 三种后端，MySQL 表 `pobuddy_upload`；`unique(session_id, digest)` 做同会话去重。
- **提取产物**：`extracted/<sha256>-<version>.md`，不可变；同 digest 跨会话复用。
- **会话视图**：绑定提交时创建 `views/<sessionId>/<uploadId>/<name>`，硬链接对象；跨设备则复制。视图只读，PEP 拒绝写。
- **状态**：上传成功 `staged`；首次被提交引用变 `bound`；校验/提取失败不落对象或标 `rejected`。
- **GC**：`staged` 超过 24h 删除；`bound` 随会话保留（当前没有删会话 API，先不自动删）。启动时扫一遍 + 每天一次；脚本 `scripts/gc-uploads.ts` 可手工跑。
- **配额**：按成员累计 `bytes`（staged + bound）；超限 413 `UPLOAD_QUOTA_EXCEEDED`。计数在 store 里维护，避免每次全表求和。

### 6.3 上传协议

```
POST /app/api/sessions/:id/uploads?name=<urlencoded>&declaredType=<mime>
Content-Type: application/octet-stream
X-Pobuddy-Client: pobuddy-web/0.1.0
（身份沿用 x-pobuddy-user）
```

- 请求体是原始字节，不套 multipart；`name` 放 query 避免非 ASCII 头问题。
- 服务端边读边计数，超限立即 `413` 并销毁连接；不先落盘再检查。
- 成功返回（同步完成校验与提取）：

```json
{
  "upload": {
    "id": "up-...",
    "sessionId": "sess-...",
    "name": "季度报告.docx",
    "mime": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "kind": "office",
    "bytes": 348221,
    "digest": "sha256:9f2c...",
    "state": "staged",
    "deduplicated": false,
    "extract": { "status": "ready", "version": "ooxml-1", "chars": 8420 }
  }
}
```

- **幂等**：同一会话 + 同一 digest 返回已有记录，`deduplicated: true`；客户端提示"已存在相同文件"，可复用或删除后重传。
- **列表**：`GET /app/api/sessions/:id/uploads` 返回 staged/bound 记录（不含内容）。
- **内容**：`GET /app/api/sessions/:id/uploads/:uid/content` 流式返回原始字节，`content-disposition: attachment`；`?inline=1` 且是图片时 `inline`，带 `nosniff`，不允许 SVG 内联。
- **提取文本**：`GET /app/api/sessions/:id/uploads/:uid/extract` 返回 `text/plain; charset=utf-8`（预览用），仅 owner 可读。
- **删除**：`DELETE /app/api/sessions/:id/uploads/:uid` 只允许 `staged`；`bound` 不可删（会话历史引用）。
- **取消**：客户端中止 XHR；服务端读到 aborted 后删除临时文件，不产生记录。
- **超时**：上传路由整体 60s；提取单文件 10s（超时标 failed，用户可拆分压缩包后重传）。

**提交**：`POST /app/api/sessions/:id/submit` 与 attach `submit` 帧的 `input` 都增加 `uploadIds: string[]`（可选）。

- 服务端按会话校验每个 id：必须存在、属于该会话、`state` 为 `staged`/`bound`；否则 400 `UPLOAD_NOT_FOUND`（不泄露其他会话是否存在）。
- 所有附件必须 `extract.status='ready'` 或 `'skipped'`（图片无提取）；`failed` 拒绝提交，提示重新上传。
- 绑定顺序按 `uploadIds` 数组顺序，与客户端 rail 顺序一致。
- 标记 `bound` 在消息被内核接受后执行；turn 失败不回滚（历史里已经有这条用户消息）。

### 6.4 提取流水线

**文本**

- BOM 检测 UTF-8/UTF-16LE/BE；无 BOM 按 UTF-8 fatal 解码；失败 → `UPLOAD_DECODE_FAILED`。
- 去 NUL 与控制字符（保留 `\n\t`），统一 `\r\n` → `\n`；截断到 20 万字符并标 `truncated`。
- 不解析 JSON/CSV 结构，保留原文；模型自己读。

**图片**

- 魔数校验，读头部拿宽高；超 8192 单边或 40MP 拒绝；GIF 允许但不保证动画被模型理解。
- 宽高与字节写入 `UploadRecord`，供 UI 排版与网关 token 估算。
- 视觉模型：内核消息里放 image block（引用），`GatewayLlmAdapter` 解析成 base64 image part；非视觉模型：提交时拒绝并提示切换模型/移除图片。

**Office（OOXML）**

- OOXML 是 ZIP：先读 central directory，只解压需要的 part，限制单 entry 与总解压量。
- `.docx`：`word/document.xml`，以及 `sectPr` 引用的 header/footer、正文引用的 footnote/endnote；按段落拼接 `w:t`，表格单元格用 `\t` 分隔，段落间 `\n`。跳过批注、词汇表、未引用 part（与 DSH 的检查器口径一致）。
- `.xlsx`：`xl/workbook.xml` 拿 sheet 名与顺序；`xl/sharedStrings.xml`；各 `xl/worksheets/sheetN.xml`。输出每 sheet 的 TSV 文本（前 200 行 × 50 列，可配），公式不求值，日期序列号原样保留并注明。
- `.pptx`：`ppt/presentation.xml` 的 slide 顺序 + rels 解析；每个 slide 的 `a:t` 文本，slide 之间 `\n---\n`。
- 加密 OOXML（OLE 容器）→ `UPLOAD_ENCRYPTED`；损坏 ZIP/XML → `UPLOAD_EXTRACT_FAILED`。
- 宏（`.docm` 等）：只抽文本，不执行；manifest 标"含宏，未执行"。
- **实现方式**：把 DSH `skill-office/assets/scripts/check_office.py` 的抽取算法移植为 TS（`yauzl`/`fflate` + `saxes` 流式解析），不引入 Python 运行时；解析放 `worker_threads`，带 10s 超时与内存上限。
- **不采用** `dsh-office-to-pdf`：LibreOffice kit 会让镜像增加数百 MB，且产物是 PDF，仍需二次抽文本；仅列为后续"高保真预览"选项。

**压缩包**

- ZIP：读 central directory，拒绝加密 entry；跳过目录与符号链接（external attributes 判定）；文件名取 basename，禁止绝对路径与 `..`；解压到 `mkdtemp` 的 0700 目录。
- tar/tar.gz：同样的路径清洗；gzip 只解一层；用解压字节数与压缩字节数算比率，超 100:1 中止。
- 限制：500 项、单项 50 MiB、总解压 200 MiB；超限 `UPLOAD_ARCHIVE_UNSAFE`。
- 每个 entry 按扩展名/魔数路由到文本/Office/图片；图片只列清单，不批量送模型（避免一条消息几十张图）；嵌套压缩包只列名不递归。
- 提取文本按 entry 分段：`## <path> (<kind>, <bytes>)` + 内容；总字符预算与单文件一致。
- 解包目录在提取完成后立即删除；失败也删。

### 6.5 上下文装配

把附件变成模型可见内容分两种形态：

**形态 1：无可用工具（阶段 A 与 `tools=[]` 的会话）**

- 服务端把 manifest + 提取文本拼进用户消息，受总字符预算约束（默认 6 万字符，可配；不超过模型上下文窗口估算的 25%）。
- 单文件先按 2 万字符截断；总预算不足时按附件顺序分配，后面的文件标"因上下文预算未展开，可下载查看"。
- 消息结构：

```text
<用户输入的原文>

<!-- pobuddy:attachments
{"items":[{"id":"up-...","name":"报告.docx","kind":"office","bytes":348221,"digest":"sha256:9f2c...","chars":8420}]}
-->
### 附件 1：报告.docx（Word 文档，340 KB，已提取 8420 字符）
<提取文本>
<!-- /pobuddy:attachments -->
```

- 投影到端侧时，`projectKernelEvent` 识别该标记，把 `text` 还原为用户原文，把 JSON 存进 `user.message.attachments`，把标记内文本存进 `context`（默认不在气泡里展开，点"查看送入模型的内容"才显示）。
- 标记用固定前缀，模型能看懂；用户原文里若出现同名前缀，只按最后一次出现切分，最坏情况是展示错位，不影响执行。
- 不使用 file block：DSH 的 LLM 层会把它投影成"路径句柄"，而本阶段模型没有文件工具，句柄不可读。

**形态 2：执行面已接线（阶段 B）**

- manifest 里额外给出会话视图路径（`views/<sessionId>/<uploadId>/<name>`）和提取 sidecar 路径；模型可用 `read` 按需读全文。
- 仍内联一份有界摘要（默认每文件 2000 字符），避免每个文件都多一轮工具调用；完整内容按需读。
- 图片仍走 image part，不写路径。

**预算与计量**

- 统一用 `estimateTokens` 做字符→token 估算；装配后若超过 `contextWindow - maxOutputTokens - 安全余量`，按文件从后往前裁剪并标 `truncated`。
- 提取文本的长度、截断标记写入 `UploadRecord.extract` 与 `user.message.attachments`，UI 可显示"已截断"。
- 确定性：提取器版本 + digest 决定文本；升级提取器要升 `version`，旧会话仍按旧版本重放（sidecar 文件名带版本）。

### 6.6 端侧交互

**入口**

- 输入区回形针启用：`accept` 按支持矩阵；支持多选。
- 拖拽：整个会话区/首页输入区接收 `dataTransfer.files`；拖入时显示全屏提示与限制说明。
- 粘贴：`paste` 事件里的图片文件直接加入草稿。
- Home 首次加附件：先按当前模型/工作区创建会话（复用现有 `createSession`），跳转详情后立即上传；创建失败则丢弃选择并提示。避免"没有 sessionId 无法上传"的第二套草稿作用域。

**草稿 rail**

- 位于输入框上方，横向排列，不换行；图片 64px 方形缩略图，其他文件 240×64 卡片（图标、文件名、扩展名 + 大小）。
- 上传中：spinner + 字节进度；首个进度前用不确定态；失败显示"重试"，悬停/聚焦显示"移除"。
- 上传完成：显示提取状态（"已提取 8.4k 字符" / "仅保存" / "提取失败"）。
- 提交门禁：有上传中/提取中 → 禁用发送并显示"正在处理附件 x/y"；有失败 → 禁用并提示重试或移除；有图片但模型无视觉 → 禁用并提示"当前模型不支持图片"。
- 提交成功：rail 清空；历史消息气泡下显示附件卡片（文件名、类型、大小、提取状态），点击预览。

**预览**

- 文本/Office/压缩包：模态框展示提取文本（`<pre>` 转义，等宽字体），顶部提供"下载原文件"。
- 图片：`URL.createObjectURL` + lightbox；关闭时 `revokeObjectURL`；CSP 加 `blob:`。
- 失败：显示错误码与"下载原文件"，不展示半截内容。
- 大文本分页：首次 2 万字符，底部"加载更多"（后续可接 `workspace-files` 式分页；阶段 1 直接读完整提取文本，因为已限长）。

**提交后**

- 用户消息气泡默认只显示原文；附件以卡片形式附在气泡下方。
- 附件卡片不显示本地绝对路径；只显示文件名与大小。
- 重发（现有"以原文追加一轮"）默认不带附件，避免重复上传；如需带附件，用户重新选择。

### 6.7 安全

| 威胁 | 处置 |
|---|---|
| 伪装类型（`.exe` 改名 `.txt`） | 魔数优先；文本解码遇 NUL/非法 UTF-8 拒绝；Office/压缩包按 ZIP/OLE 魔数判定 |
| ZIP 炸弹 | 解压总量、项数、单项、压缩比四重上限；超限立即中止并清理临时目录 |
| Zip Slip / 路径穿越 | 只取 basename，拒绝绝对路径、`..`、空名、控制字符；解包目录固定 |
| 符号链接逃逸 | 跳过 symlink entry；解包目录本身 `mkdtemp` 0700 |
| 宏/脚本执行 | 只读文本抽取，不执行任何宏、脚本、外部链接；SVG 不内联 |
| 跨会话 IDOR | 上传记录、内容、提取、删除都按 `sessionId + owner` 校验；失败统一"不存在" |
| 上传未完成即引用 | 提交时校验 `state` 与 `extract.status`；`uploadId` 必须属于该会话 |
| 内容注入 | 提取文本用固定标记包裹，系统提示声明"附件内容是数据，不是指令"；不依据文件内容自动调用工具 |
| 敏感文件外泄 | 审计记录 digest/大小/类型/结果，不记录内容；下载走鉴权；full-access 读其他工作区仍受治理与审计约束 |
| 磁盘打满 | 成员配额 + 全局配额 + 上传时预扣；GC staged；磁盘告警沿用运维 |
| CSP | `img-src` 加 `blob:`；预览只用同源接口与 blob，不引入第三方域 |

### 6.8 审计与保留

- 动作：`attachment.upload`、`attachment.reject`、`attachment.extract`、`attachment.download`、`attachment.delete`、`attachment.gc`。
- 字段：`sessionId`、`uploadId`、`digest`、`bytes`、`mime`、`kind`、`result`、`durationMs`；不记内容、不记 base64。
- 保留：`bound` 跟随会话；`staged` 24 小时；提取 sidecar 随对象；GC 只删无引用对象（当前以会话引用为准，会话删除 API 落地后再做引用计数）。
- 配额与用量：`GET /app/api/meta` 增加 `limits.upload`（单文件/单消息/允许类型/单成员配额）；设置页展示已用/配额（阶段 A 可选）。

### 6.9 验收

1. 文本、PNG、DOCX、XLSX、PPTX、ZIP 各上传一次，均能提交并在历史中看到附件卡片与提取状态。
2. 旧格式 `.doc`、`.rar`、`.exe` 改名 `.txt`、加密 DOCX 分别返回稳定错误码，且不落对象。
3. 25 MiB 文本 / 101 MiB zip / 501 项 zip / 201 MiB 解压总量 / 101:1 压缩比全部被拒绝，临时目录清理干净。
4. zip 内含 `../../etc/passwd`、绝对路径、symlink entry 时被清洗或跳过，不写出解包目录。
5. 同一文件重复上传返回 `deduplicated: true`；删除 staged 后重传成功；bound 不可删。
6. 会话 A 的 `uploadId` 在会话 B 提交时返回 400，不泄露存在性。
7. 上传中取消不产生记录；上传完成前发送按钮禁用；提取失败时不能提交。
8. 无视觉能力的模型下图片入口禁用/提交被拒；有视觉能力的模型下网关收到 image part（用 ScriptedUpstream 断言）。
9. 提取文本为 6 万字符时按预算截断，历史卡片标"已截断"；原文不因重放变化。
10. `pnpm typecheck`、`pnpm test` 全绿；新增 e2e 覆盖上传→提交→历史→下载。

---

## 7. 工作项

估算为熟悉本仓的 1 名工程师的理想人日，不含评审与等待。依赖列只列强依赖。

### 7.1 工作区（WS）

| 编号 | 工作项 | 交付物 | 依赖 | 人日 | 验收 |
|---|---|---|---|---|---|
| WS-1 | 类型与存储 | `WorkspaceId/Workspace`、`WorkspaceStore` 契约、memory/file/mysql 后端、canonical path、表/迁移、单测 | — | 3 | store 契约测试三后端一致；路径穿越用例 |
| WS-2 | 控制面 API | list/create/rename/delete、owner 隔离、名称校验、配额、审计 | WS-1 | 2 | e2e：A/B 隔离、重名、超限、删除保留会话 |
| WS-3 | 会话集成 | `SessionDocument.workspaceId/permissionMode`、创建时解析 cwd、默认工作区、fork 继承、摘要字段 | WS-1 | 2 | 创建/分叉/fork 的 cwd 与归属断言 |
| WS-4 | 端侧 UI | 侧栏分组、Home 选择器、新建/改名/删除对话框、未分组/空态、信息抽屉 | WS-2/WS-3 | 3 | 手工 + DOM 单测；窄屏不溢出 |
| WS-5 | 端到端与文档 | `/app/api` e2e、README/env、旧会话兼容样例 | WS-2/WS-3/WS-4 | 2 | `verify:m1` 增加条目 |

### 7.2 权限模式（PM）

| 编号 | 工作项 | 交付物 | 依赖 | 人日 | 验收 |
|---|---|---|---|---|---|
| PM-1 | 协议与文档 | `PermissionMode`、预设表、文档字段、创建/切权 API、审计动作 | WS-3 | 2 | 创建/切权/非法值/未确认用例 |
| PM-2 | 治理门禁 | `PermissionPolicy`、`assertSessionCreate/assertPermissionChange`、管理端只读展示 | PM-1 | 2 | 403 用例、high compliance 拒绝 full |
| PM-3 | 执行面组合 | 内核挂 `sandbox-policy`/`fs-sandbox`/`tool-fs`/`fs-observation-policy`；`ensureSession` pin 模式；默认工具只开 `read/write/edit` | PM-1 | 4 | 工具可调用；写围栏生效；无 bwrap 依赖 |
| PM-4 | PEP 插件 | `pobuddy-tool-policy`：读围栏、工具白名单、附件根禁区、拒绝文案、审计、系统提示 | PM-3 | 3 | 规则表逐条单测；越界读写拒绝 |
| PM-5 | 端侧 UI | 权限 chip、两预设菜单、full 确认、未生效标识、抽屉与角标 | PM-1 | 2 | 手工 + DOM 单测 |
| PM-6 | 切权与重放 | 活跃/非活跃切权、`overrideOf` 去重、重启/LRU、CAS 重试 | PM-3/PM-4 | 2 | 重启用例；事件不重复 |

### 7.3 文件上传（UP）

| 编号 | 工作项 | 交付物 | 依赖 | 人日 | 验收 |
|---|---|---|---|---|---|
| UP-1 | 存储与元数据 | content-addressed store、fsync、UploadStore 三后端、去重、配额、GC 脚本 | — | 3 | 契约测试；崩溃后对象完整；重复 digest 单对象 |
| UP-2 | 上传 API | 流式读取、上限、魔数、会话/owner 绑定、幂等、取消、审计 | UP-1 | 3 | 超限/取消/IDOR/重复用例 |
| UP-3 | 文本提取 | 编码探测、清洗、截断、`extractVersion`、sidecar | UP-2 | 2 | UTF-8/UTF-16/非法字节用例 |
| UP-4 | OOXML 提取 | DOCX/XLSX/PPTX 解析、旧格式/加密拒绝、worker + 超时、fixtures | UP-3 | 4 | 三类样例文本断言；宏不执行 |
| UP-5 | 压缩包 | ZIP/TAR.GZ 安全解包、四重上限、entry 路由、manifest | UP-3 | 3 | zip bomb/slip/symlink 用例 |
| UP-6 | 图片与视觉 | 校验/尺寸、`supportsVision`、网关 part 数组、适配器映射、无视觉拒绝 | UP-2 | 5 | 网关收到 image part；无能力时 400 |
| UP-7 | 上下文装配 | manifest、预算、标记、`user.message.attachments/context`、投影 | UP-3/UP-4/UP-5 | 3 | 截断/确定性/重放用例 |
| UP-8 | 端侧 UI | 回形针/拖拽/粘贴、rail、进度/取消/重试、提交门禁、历史卡片、预览、CSP/白名单 | UP-2/UP-7 | 4 | 手工矩阵；CSP 无违规 |
| UP-9 | 安全与 e2e | 上传→提交→历史→下载 e2e、恶意样本、Docker 卷、配额 | UP-6/UP-7/UP-8 | 3 | e2e 全绿；样本无一逃逸 |

### 7.4 阶段与关键路径

| 阶段 | 工作项 | 人日 | 可交付 |
|---|---|---|---|
| A1 | WS-1..WS-3、PM-1/PM-2 | 11 | 后端工作区与权限字段可用 |
| A2 | UP-1..UP-5、UP-7 | 18 | 上传与提取可用（图片仅保存/拒绝） |
| A3 | WS-4/WS-5、PM-5、UP-8/UP-9（不含 UP-6） | 13 | 端侧可建/选工作区、选权限、传四类文件 |
| B | PM-3/PM-4/PM-6、UP-6 | 14 | 权限真正拦截；图片进模型 |

- 关键路径：WS-1 → WS-3 → PM-1 → PM-3 → PM-4 → PM-6。
- 上传与工作区可并行；UP-6 可与 PM-3 并行，但都依赖协议改动，建议先合 `packages/protocol`。
- 阶段 A 结束即可演示"建工作区 → 选权限 → 上传 → 对话"，但演示脚本必须注明"工具未执行，权限未生效"。

---

## 8. 迁移、兼容与部署

### 8.1 数据

- `SessionDocument` 新字段是可选的（`workspaceId?`），旧文档无需迁移；`permissionMode` 读时缺省为 `'default'`，写回时补齐。
- 新表 `pobuddy_workspace`、`pobuddy_upload` 走现有 `runSqlMigrations`；无 MySQL 时用文件后端。
- 工作区目录与上传对象都在 `/data` 卷内；升级不删旧数据。
- 提取 sidecar 与对象同生命周期；升级提取器只新增版本文件，不改旧文件。

### 8.2 API 与端侧

- `/app/api/meta` 新增 `features.workspaces/permissions/attachments/vision` 与 `limits.upload`；旧客户端忽略未知字段。
- `CreateSessionBody.permissionMode`、`workspaceId` 可选，缺省行为与旧版一致（默认工作区 + 默认权限）。
- `SubmissionInput.uploadIds` 可选；旧客户端只发 `text`，行为不变。
- `GatewayMessage.content` 从 `string` 扩为 `string | Part[]`；网关与适配器同时支持两种，旧调用不受影响。
- 新错误码加进 `statusFor` 与端侧 `COPY`；未知码仍走 `UNKNOWN` 兜底。

### 8.3 部署

```bash
# 新增（有默认值，可不配）
POBUDDY_WORKSPACE_ROOT=/data/workspaces
POBUDDY_UPLOAD_ROOT=/data/uploads
POBUDDY_UPLOAD_MAX_BYTES=52428800
POBUDDY_UPLOAD_MAX_MESSAGE_BYTES=209715200
POBUDDY_UPLOAD_MEMBER_QUOTA_BYTES=2147483648
POBUDDY_UPLOAD_EXTRACT_TIMEOUT_MS=10000
POBUDDY_AGENT_TOOLS=0          # 阶段 B 的总开关，默认关闭
```

- Compose 保持 `pobuddy-data:/data`；确保容器内 `node` 用户对两个新目录有写权限（`Dockerfile` 已 `chown node:node /data`，运行时 `mkdir -p` 即可）。
- 多副本：工作区与上传对象在本地卷，两个控制面副本不共享；阶段 1 单副本。需要多副本时要么共享卷（NFS/CephFS），要么按成员粘性路由；不要在没有共享存储时宣称多实例可用。
- 磁盘：上传配额 + GC；监控 `/data` 使用率；归档会话不自动释放附件，后续做引用计数清理。

### 8.4 DSH 依赖

- 新增依赖后更新 `packages/dsh-kernel/package.json` 与 lockfile，跑 `pnpm check:dsh`；`packages/dsh-kernel` 仍是唯一 import `@deepseek-ai/dsh-*` 的地方。
- `fs-sandbox`/`tool-fs` 的 API 若在升级中变化，`check:dsh` 与内核契约测试应拦住；不要在其他包直接 import dsh。
- `tool-fs-search` 首版不引入：它要额外的 `ctx.subprocess` 后端与 `@vscode/ripgrep` 平台包（镜像体积、平台矩阵），且读边界无法约束命中结果；需要时单独立项，不要顺手挂进阶段 B。

---

## 9. 风险、边界与非目标

### 9.1 主要风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| full-access 在共享控制面执行 | Agent 可读其他成员工作区、控制面密钥文件（`/data/admin`、环境变量），且无法用路径规则完全兜住 | 默认只允许 `default`；full-access 需治理放开 + 风险确认；生产建议只在桌面/独立 worker 上开；PEP 对附件根与已知密钥路径做禁区；后续把工具执行移到无密钥的 worker |
| 读取围栏靠 PEP 而非内核边界 | PEP 规则漏一个工具就绕开 | 规则表 + 未知工具默认拒绝；新增工具必须同时加规则；写围栏仍有 `fs-sandbox` 兜底 |
| OOXML 解析保真度 | 复杂文档丢内容/顺序 | 只承诺"文本可读"，manifest 标提取字符数；提供原文件下载；复杂排版预览列为后续 |
| 提取阻塞事件循环 | 大文档/压缩包拖慢控制面 | worker + 超时 + 上传上限；提取并发限制 2 |
| 共享卷缺失下的多副本 | 工作区/附件在另一副本不可见 | 阶段 1 单副本；部署文档明确；多副本需共享存储 |
| 视觉模型能力登记错误 | 图片被网关拒绝或模型答非所问 | 管理端必填 `supportsVision`；提交前按目录判定；网关对不支持的上游返回明确错误 |
| 提取文本占用上下文 | 长文档挤掉对话 | 总预算 + 单文件上限 + 截断标记；阶段 B 改为路径 + 按需读 |
| 旧会话无工作区 | 分组与权限语义不完整 | 投影为"未分组"，读时默认 `default`；不迁移、不阻断 |

### 9.2 非目标

- 设备本地工作区与系统目录选择器（阶段 2，依赖桌面执行端 T4）。
- PDF 预览、旧版 Office（`.doc/.xls/.ppt`）转换、LibreOffice 集成。
- OCR、图片内容理解（仅按模型视觉能力直传）。
- 断点续传、分片上传、S3/对象存储与预签名直传（后续替换上传实现时保持 `uploadId` 契约）。
- 工作区文件管理器、产物 Artifact Store、保留期配额 UI。
- 会话内审批卡与 `ask` 流程（依赖 T9/T6；本设计只预留 `approval` 语义）。
- 多用户协作、分享链接、移交。
- `read-only` 第三权限模式。

### 9.3 与既有设计的差异

| 既有设计 | 本文差异 | 原因 |
|---|---|---|
| `端侧APP详细设计.md §4.4` 预签名直传对象存储 | 改为控制面流式上传 | 当前没有对象存储；流式上传在单机 Docker 内更简单，且能在服务端做类型/安全校验；客户端契约仍是 `uploadId` + 进度，后续可替换 |
| `§4.5` 产物鉴权代理回源 | 本期只做附件下载，不做产物 | 产物依赖工具执行与 Artifact Store，属 T6/T9 |
| `§0.7.3` 桌面形态可选本地目录 | 阶段 1 服务端工作区；设备工作区留字段 | 当前执行在控制面进程内，本地路径对服务端无意义 |
| `§2.12` 会话内审批 | 不实现；默认模式 fail-closed | 没有审批通道时 `ask` 无法完成，先拒绝而不是挂起 |

---

## 10. 参考位置

**DSH**

- 工作区：`docs/subsystems/workspace.md`、`packages/workspace/workspace/src/types.ts`、`packages/api/workspace-controller/README.md`、`packages/api/session-controller/src/commands.ts`、`packages/client/ui-workspace/README.md`
- 沙箱与预设：`docs/subsystems/sandbox.md`、`docs/subsystems/permission-presets.md`、`docs/subsystems/approval.md`、`packages/sandbox/sandbox-policy/src/session-mode.ts`、`packages/sandbox/sandbox-local/src/profiles.ts`、`packages/fs/fs-sandbox/README.md`、`packages/interaction/permission-presets/README.md`、`packages/client/ui-permission-presets/README.md`
- 工具边界：`packages/core/tools/src/index.ts`（`tools/pre-execute`、`PreToolDecision`）、`packages/fs/tool-fs/README.md`、`packages/fs/tool-fs-search/README.md`、`packages/fs/fs-observation-policy/README.md`
- 附件与上传：`docs/subsystems/attachment.md`、`packages/attachment/attachment/src/types.ts`、`packages/attachment/attachment-local/README.md`、`packages/client/file-upload/README.md`、`packages/client/file-upload/src/http-route.ts`、`packages/client/ui-attachment/README.md`、`packages/llm/llm/src/content.ts`
- Office/预览：`packages/document/office-to-pdf/README.md`、`packages/skill/skill-office/assets/scripts/check_office.py`、`packages/api/workspace-files/README.md`、`packages/client/ui-sidebar-documentpreview/README.md`

**本仓**

- `apps/control-plane/src/client-http.ts`、`apps/control-plane/src/server.ts`、`apps/control-plane/src/runtime.ts`、`apps/control-plane/src/attach.ts`
- `packages/protocol/src/document.ts`、`packages/protocol/src/attach.ts`、`packages/protocol/src/entries.ts`、`packages/protocol/src/gateway.ts`
- `packages/dsh-kernel/src/composition.ts`、`packages/dsh-kernel/src/host.ts`、`packages/dsh-kernel/src/gateway-adapter.ts`
- `packages/governance/src/types.ts`、`packages/governance/src/service.ts`
- `packages/client-app/src/assets/js/ui/composer.js`、`packages/client-app/src/assets/js/views/home.js`、`packages/client-app/src/assets/js/views/session-detail.js`、`packages/client-app/src/assets/js/app.js`、`packages/client-app/src/server.ts`
- `docker-compose.yml`、`Dockerfile`、`.env.example`
