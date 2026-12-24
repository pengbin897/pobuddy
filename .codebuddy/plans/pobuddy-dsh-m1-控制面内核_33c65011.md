---
name: pobuddy-dsh-m1-控制面内核
overview: 在空仓库 pobuddy-dsh 中从零搭建 TypeScript(pnpm monorepo) 的 M1 控制面内核：Single Commit Line Session Store（内存实现 + 契约测试）、Durable Task 检查点续跑、Kernel Host Service（DSH kernel 实例池/空闲逐出）、Model Gateway（NDJSON 流式 + 取消传播）、Client Attach 协议（提交序列订阅/断线续传）、会话分叉与 reset，并交付阶段 0 的三个 PoC 验收。
---

## 用户需求

按 `design/enterprise-agent-platform-on-dsh.md` 实施，本轮落地 **M1（阶段 0 + 阶段 1）**：在空仓库 `pobuddy-dsh` 中从零构建"脑集中"的企业级 Agent 管控平台控制面内核，以 DSH 为底座、以 npm 包方式集成，用 TypeScript 实现，存储先做内存实现并配套契约测试。

## 产品概述

平台的控制面自身承载 agent loop（模型调用、上下文组装、工具决策、会话状态），所有会话状态只有一个事实源，客户端通过 WebSocket 接入同一会话协作。本轮不涉及执行面路由调度、治理与协作权限，但需为后续阶段留出接入位。

## 核心功能

**会话状态单提交线**
- 一个会话的状态由三类记录组成：不可变 transcript 条目、类型化 JSON 文档（模型/思考级别/工具集/工作目录等运行配置）、持久化任务状态机。
- 所有变更通过一次原子提交完成，可同时追加条目、修改文档、创建任务；要么全部落地，要么全部不落地。
- 只有已提交的内容才对接入客户端可见，不存在"内存态"与"持久态"两个事实源。
- 单写者：同一会话同一时刻只有一个内核实例持有写权，其他接入者为只读或可提交输入；写权带租约与纪元，过期可被接管，旧纪元写入被拒绝。

**崩溃续跑**
- 模型调用与每次工具执行都是带检查点的持久任务。
- 进程重启后扫描未终结任务，从最近检查点续跑；崩溃时进行中的模型请求计为一次失败尝试，按重试策略处理，连续失败则终结并记录原因。
- 续跑不产生重复条目。

**内核托管**
- 会话生命周期完整：创建、恢复、分叉、关闭、归档。
- 每个活跃会话对应一个内核实例；空闲会话的内核可被逐出，逐出无损（状态已全部落库），再次激活时从已提交状态重建。
- 运行配置来自会话文档，每次运行前解析校验，客户端不能直接传内核构造参数。
- 单实例可水平扩展，会话按一致性哈希分配，实例宕机后可接管并续跑。

**模型网关**
- 平台唯一出模型口，模型凭证只存在网关侧，不进入内核配置或环境。
- 内核通过网关适配器发起调用，请求以流式增量返回；用户级速率限制生效。
- 取消可端到端传播：客户端取消后 1 秒内模型请求中止。

**接入与协作**
- 客户端通过 WebSocket 接入会话，订阅提交序列事件流（条目/文档/任务/状态）。
- 提交输入进入会话收件箱排队，同一会话按到达顺序串行化。
- 断线重连带提交序号续传，无重复、无丢失。
- 只读接入者的任何写操作被拒绝并留痕。
- 基于任意条目从会话分叉出独立分支，原会话不受影响；支持会话 reset。

**执行端最小验证**
- 提供统一执行端抽象与进程内实现，并额外提供一个远程 WebSocket 执行端，使内核无需改动即可把工具调用转发到远端哑执行进程；远端被杀时内核收到结构化错误。此为后续四类执行端的接入位。

**交付形态**
- 提供可一键启动的控制面进程、HTTP 接口与 WebSocket 接入协议，以及覆盖上述每条验收标准的可执行测试与验收清单。


## 技术栈

| 维度 | 选择 |
|---|---|
| 语言/运行时 | TypeScript 5.7+ / Node 22（ESM，`type: module`） |
| 仓库形态 | pnpm workspace monorepo（`packages/*`、`apps/*`），`workspace:*` 内部依赖 |
| 构建 | `tsc` 输出 `dist/`，`tsx` 用于开发与脚本 |
| 测试 | vitest（单元 + 契约 + E2E），`tsx` 驱动的验收脚本 |
| 底座 | `@deepseek-ai/dsh-*` npm 包，**锁定单一版本**（首选 `next` 通道 `0.3.0-rc.4`） |
| 内核组合 | cordis Loader 组合（`app-boot` 的 `boot()` 加载自研 `cordis.yml`） |
| 传输 | HTTP（控制面 API）+ WebSocket（attach）+ NDJSON 流（模型网关） |
| 存储 | Session Store 五方法抽象；`MemoryBackend`（主路径）+ `FileJournalBackend`（崩溃续跑验收） |

**版本风险与强制闸门**：本地 `~/Projects/deepseek-harness` 源码为 `0.1.6-alpha.2`，npm `next` 为 `0.3.0-rc.4`，API 可能已变。因此第一个任务必须包含 surface 校验脚本：安装后读取 `node_modules/@deepseek-ai/dsh-*` 的 `.d.ts`，逐一断言本计划依赖的符号存在（`boot`、`Agent.cancel/followup/whenIdle`、`SessionPersistence`/`SessionHandle`、`LlmProviderAdapter` 注册、`SessionsService.create/fork`）。任一项缺失即回落 `0.1.6-alpha.2` 并同步调整，禁止凭本地源码签名硬编码。

## 实现方案

### 核心决策：内核进程内挂载（而非子进程协议）

DSH 提供两条出进程通道，但都不满足 M1：

- `dsh-sdk-protocol` 只有 `initialize` / `session/prompt` / `shutdown`，**没有 cancel**，无法满足"取消端到端 < 1s"；
- `dsh-acp` 有 `session/cancel`，但明确**不支持 fork 与 transcript replay**，无法满足 1.6 分叉与"从存储重建内核"。

因此 KHS 采用**进程内组合**：每个 KHS 进程用 `boot()` 挂载一份 cordis 组合（等价于设计 §3.2 "每活跃会话加载一个 kernel 实例"的内核宿主），会话级实例通过 `ctx.agents` 的 create/resume 与 `ctx.sessions` 承载，逐出即 dispose 该会话的 agent scope（O(1)，不销毁整棵树），满足"1000 空闲会话内存水位"。

### 核心决策：Session Store 是唯一事实源，内核是投影

- 实现 `@deepseek-ai/dsh-session-persistence` 的 **provider**（该包是 seam：导出抽象 `SessionPersistence`、`SessionHandle` 契约、单写者错误、以及 `runPersistenceContract` / `runLiveWritePathContract` 两套共享契约测试），把内核的 `session/event` 写入路由到我们的 Session Store。
- 于是条目、文档、任务共用一个 store、一个单调 `seq`、一条提交序列；单写者由 store 的 epoch/租约实现（内核侧 `SessionAlreadyOwnedError` 与我们的 fencing 对齐）。
- 会话激活时从 store 已提交前缀重建内核；提交语义保证 attach 只能看到已提交内容。
- 好处：溯源单一、逐出无损、fork 可用（`ctx.sessions.fork()` 从稳定前缀分叉）、内核崩溃只丢未提交片段。

### 核心决策：凭证与取消都经网关

- 内核挂载**自研 `dsh-llm` provider 适配器**（route 名 `pobuddy-gateway`），它只向 Model Gateway 发 NDJSON 流请求，不读任何 provider key；Gateway 侧持有凭证（`CredentialStore` 抽象，M1 为环境变量+内存实现，预留 Vault 位）。
- 取消链路：attach `cancel` → `agent.cancel(cause)` → 适配器将 `AbortSignal` 传向 Gateway → Gateway abort 上游 fetch → 适配器产出 `aborted` 终结 chunk。全链路无轮询。

### 崩溃续跑的诚实取舍

用户选择"内存先行"，但 0.3 验收要求 `kill -9` 后从检查点续跑，纯内存无法验证。方案：Store 后端抽象二实现——`MemoryBackend`（契约测试与常规路径）与 `FileJournalBackend`（append-only NDJSON + 启动回放，约 40 行级）。0.3 用后者做真实崩溃续跑，Postgres/SQLite 适配器按同一契约测试套件后置补齐。这既守住"内存先行"，又让验收可执行。

### 性能要点

- 条目追加 amortized O(1)；`readEntries(sinceSeq)` 走游标增量，禁止全量重放（10 万条目 attach 首屏只读尾部窗口 + 头部摘要）。
- attach 事件走 push 广播（按会话订阅者集合），不做轮询；重连按 cursor 从 store 补发。
- 会话内核池用 `Map` + 双向链表实现 O(1) LRU 触碰与逐出。
- 一致性哈希仅做分片决策（M1 单实例直通），保留 `ShardRouter` 接口避免后续改造。
- 文档写入用版本号 CAS，冲突返回 `DOCUMENT_VERSION_CONFLICT` 由调用方重读重试，避免长事务。

### 错误处理与可观测

- 统一 `PobuddyError { code, message, retryable, detail }`；错误码分层：`STORE_*` / `TASK_*` / `KERNEL_*` / `GATEWAY_*` / `ATTACH_*` / `EXEC_*`。
- 结构化日志（`pino` 或轻量自研 `logger`），会话级 `sessionId` + `seq` + `epoch` 作为字段；日志不打印凭证、不打印完整 transcript（只打摘要与长度）。

## 架构设计

```mermaid
graph TD
    C[Client] -->|WS attach| AG[Attach Gateway]
    C -->|HTTP| API[Control Plane API]
    AG --> SS[(Session Store - 唯一事实源)]
    API --> SS
    API --> KHS[Kernel Host]
    KHS --> SS
    KHS -->|dsh-llm adapter| MG[Model Gateway]
    MG -->|provider key| P[Upstream LLM]
    KHS -->|ExecHost 路由| EH[ExecHost: InProcess / WS Remote]
    KHS --> DT[Durable Task Scheduler]
    DT --> SS
```

- **提交链**：`Control Plane API / Attach submit` → `SessionStore.commit(tx)` → 分配 `seq` → 广播 `commit` 事件 → Attach 推送；内核侧 `session/event` 经 persistence provider 进入同一 store 的批窗口，由 `commit(tx)` 统一收口。
- **读链**：attach 连上后 `readEntries(cursor)` + 订阅增量；内核激活时 `readEntries(0..n)` 重放 + `scanPendingTasks()` 续跑。

## 目录结构

```
pobuddy-dsh/
├── package.json                          # [NEW] 根工作区脚本：dev / build / test / check:dsh / verify:m1
├── pnpm-workspace.yaml                    # [NEW] packages/*、apps/*
├── tsconfig.base.json                     # [NEW] strict + NodeNext + composite
├── vitest.config.ts                       # [NEW] 单元/契约/E2E 三个 project 分组
├── README.md                              # [NEW] 架构映射（设计章节↔模块）、启动方式、M1 验收矩阵与欠账清单
├── design/enterprise-agent-platform-on-dsh.md  # [KEEP] 不动
├── packages/
│   ├── protocol/
│   │   └── src/{index,ids,entries,document,tasks,commit,attach,submission,errors,exec-host}.ts
│   │       # [NEW] 领域契约单一出口。Entry（不可变条目：类型+负载+seq）、Document（agent 配置/运行态/用量，带 version）、Task（generation|tool 状态机）、CommitTx/CommitEvent、attach 事件信封与 submission 信封、错误码、ExecHost 接口。禁止其他包重复定义类型
│   ├── session-store/
│   │   └── src/{index,store,commit-line,writer-lock,backends/memory,backends/file-journal,testing/contract}.ts
│   │       # [NEW] 五方法最小接口（appendEntries/readEntries/casDocument/putTaskCheckpoint/scanPendingTasks）+ 单写者 fencing（epoch 单调、旧纪元写被拒）+ 原子 commit + 广播；MemoryBackend 与 FileJournalBackend（NDJSON 追加+启动回放+未终结任务扫描）；testing/contract 导出可复用契约测试套件
│   ├── durable-task/
│   │   └── src/{index,scheduler,retry-policy,checkpoint}.ts
│   │       # [NEW] task 状态机（pending→running→succeeded/failed/cancelled）、检查点写入、启动扫描续跑、失败尝试计数与可配重试策略（最大次数/退避/是否换执行端）
│   ├── exec-host/
│   │   └── src/{index,types,in-process,ws-remote,tool-bridge}.ts
│   │       # [NEW] ExecHost 抽象（invoke/cancel/结构化错误）+ 进程内实现 + WS 远程实现（幂等 callId、超时、取消、断连→结构化失败）+ tool-bridge 把 ExecHost 包装成 DSH 工具供内核调用
│   ├── dsh-kernel/
│   │   └── src/{index,boot,adapter,persistence-provider,agent-scope,eviction,shard-router}.ts
│   │       # [NEW] 全仓唯一允许 import @deepseek-ai/dsh-* 的包。boot() 加载 ../../kernel/composition.cordis.yml；persistence-provider 实现 SessionPersistence seam 接 store；agent-scope 封装 create/resume/followup/steer/cancel/whenIdle；eviction 为 LRU 逐出；shard-router 为一致性哈希（单实例直通）
│   ├── llm-gateway-adapter/
│   │   └── src/{index,adapter,ndjson}.ts
│   │       # [NEW] dsh-llm provider 适配器，注册 route `pobuddy-gateway`，把 llm.stream 请求转成 NDJSON 调 Model Gateway，正确产出 token chunk 与 error/aborted 终结 chunk，透传 AbortSignal；不含任何 provider key
│   └── test-support/
│       └── src/{scripted-llm,ws-dumb-worker,fixtures}.ts
│           # [NEW] 确定性 scripted LLM（无 API key 时跑通 0.1 全链路）、50 行级哑 WS worker（供 0.2 kill 测试）、通用夹具
├── apps/
│   ├── model-gateway/
│   │   └── src/{index,server,stream,credentials,rate-limit}.ts
│   │       # [NEW] 唯一模型出口：CredentialStore 抽象（env+内存，预留 Vault）、NDJSON 流式转发、上游 abort 传播、用户级令牌桶限流（超限返回 RATE_LIMIT 错误 chunk 或 429）
│   └── control-plane/
│       └── src/{index,server,http/{sessions,fork,submit,cancel},attach/{hub,protocol,resume},runtime/lifecycle}.ts
│           # [NEW] HTTP API（创建/查询/分叉/reset/提交/取消/归档）+ Attach WS（订阅提交序列、cursor 续传、只读拒写、inbox 排队）+ runtime/lifecycle 驱动 KHS 激活/逐出/接管
├── kernel/composition.cordis.yml          # [NEW] DSH cordis 组合：dsh-agent、dsh-agent-loop、dsh-session、dsh-compaction、dsh-spill、dsh-system-prompt、我们的 persistence-provider、llm-gateway-adapter、tool-bridge
├── scripts/
│   ├── check-dsh-surface.ts               # [NEW] 安装后校验依赖符号存在，缺失即失败
│   └── verify-m1.ts                       # [NEW] 串起 0.1/0.2/0.3/1.1~1.6 验收输出
└── tests/e2e/
    ├── turn-roundtrip.test.ts             # [NEW] 0.1 完整 turn 全落库
    ├── remote-exec-kill.test.ts           # [NEW] 0.2 kill worker 结构化错误
    ├── crash-resume.test.ts               # [NEW] 0.3 kill -9 后续跑、无重复条目
    ├── attach-resume.test.ts              # [NEW] 断线续传无重复无丢失、只读拒写
    ├── fork-reset.test.ts                 # [NEW] 分叉独立演进、reset 语义
    └── cancel-propagation.test.ts         # [NEW] 取消端到端 < 1s
```

## 关键契约

```ts
// packages/protocol/src/commit.ts —— 单提交线唯一入口，其余写入 API 均以此实现
export interface CommitTx {
  readonly sessionId: SessionId
  readonly epoch: number                       // 单写者纪元，旧纪元提交被拒
  entries?: readonly NewEntry[]                // 不可变 transcript 追加
  document?: { expectedVersion: number; next: SessionDocument }  // CAS
  tasks?: readonly TaskMutation[]              // 创建/推进/检查点/终结
}
export interface CommitResult { seq: number; events: readonly CommitEvent[] }

export interface SessionStore {
  acquireWriter(sessionId: SessionId, ownerId: string, ttlMs: number): Promise<WriterLease>
  renewWriter(lease: WriterLease): Promise<WriterLease>
  releaseWriter(lease: WriterLease): Promise<void>
  commit(tx: CommitTx): Promise<CommitResult>          // 全成功或全失败，分配单调 seq 并广播
  readEntries(sessionId: SessionId, sinceSeq: number, limit: number): Promise<EntryPage>
  readDocument(sessionId: SessionId): Promise<SessionDocument>
  putTaskCheckpoint(taskId: TaskId, checkpoint: TaskCheckpoint): Promise<void>
  scanPendingTasks(): Promise<readonly TaskRecord[]>
}
```

```ts
// packages/protocol/src/exec-host.ts —— 与设计 §3.3/§3.4 对齐的接入位，M2 只需新增实现
export interface ExecHost {
  readonly kind: 'in-process' | 'ws-remote'
  invoke(req: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult>
  cancel(callId: CallId): Promise<void>
}
```

## 实施要点

- **依赖边界**：只有 `packages/dsh-kernel` 与 `packages/llm-gateway-adapter` 可以 import `@deepseek-ai/*`；`protocol` / `session-store` / `exec-host` / `apps/*` 不得直接依赖底座，保证内核可回放与升级隔离（对应设计 §6 "kernel 组合层集中一处封装"）。
- **describe 而非 copy**：`kernel/composition.cordis.yml` 以 `~/Projects/deepseek-harness/packages/bundle/sdk-app` 与 `bundle/base` 为蓝本改写，字段名以安装版本 README / `docs/config-catalog.md` 为准，不凭记忆拼写。
- **原子性验证**：契约测试必须包含"第 N 条条目写入后抛错 → 整笔 commit 不可见、seq 不前进"，以及"attach 从不观察到未提交条目"。
- **崩溃测试**：`crash-resume.test.ts` 用子进程跑 `FileJournalBackend` 版本，`process.kill(pid, 'SIGKILL')` 后重启断言 `seq` 连续、无重复 entry、未终结 task 续跑、失败尝试计数 +1。
- **attach 续传**：cursor 用 `seq`，服务端保留最近 N 条事件环形缓冲；cursor 过旧时返回 `RESYNC_REQUIRED` 让客户端走 `readEntries` 补全，避免内存无界。
- **只读拒写留痕**：WS 上任何 `submit`/`cancel` 帧来自 viewer 时回 `FORBIDDEN_READ_ONLY` 并落一条 `audit` 日志（M1 只落结构化日志，正式审计流见阶段 3）。
- **凭证零泄漏校验**：E2E 断言内核 ctx 与进程 `env` 中不存在 `DEEPSEEK_API_KEY` 等 provider key；key 仅注入 Model Gateway 进程。
- **欠账显式化**：README 验收矩阵标注内存实现下暂缓项（10 万条目 P95 基准、多实例接管、Postgres 适配器）、以及 M2/M3 的接口占位。
- 不修改 `~/Projects/deepseek-harness`；不实现阶段 2/3/4/5 功能代码。


## Agent Extensions

### SubAgent
- **code-explorer**
  - Purpose: 在 `~/Projects/deepseek-harness`
