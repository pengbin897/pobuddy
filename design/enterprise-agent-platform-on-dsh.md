# 基于 DSH 的企业级 Agent 管控平台改造设计

- 版本：v1.0（草案）
- 状态：待评审
- 定位：企业级多用户、强管控、可协作、侧重内部资源共享的用户 Agent 管控平台（兼顾个人 Agent 能力）

## 1. 背景与设计目标

### 1.1 产品定位推导出的架构约束

| 定位 | 架构约束 |
|---|---|
| 强管控 | 策略与审计必须在服务端闭环；进入模型上下文的内容可前置干预；凭证不出控制面 |
| 多用户 | 会话状态单事实源；执行资源统一调度（配额、并发、公平性） |
| 可协作 | 会话不绑定任何一台机器；多人可查看、可接管、可分叉 |
| 内部资源共享 | 执行应靠近共享资源（知识库、技能包、GPU/构建池）；执行资源池化 |
| 兼顾个人 Agent | 保留本地文件/终端/浏览器/电脑操作能力，作为受控执行端接入 |

### 1.2 核心架构决策

**脑集中，手分布。** Agent loop（模型调用、上下文组装、工具决策、会话状态）唯一地运行在控制面；工具执行通过 DSH 的 ExecHost 抽象路由到不同执行环境（服务端进程内、沙箱容器、远程瘦执行端）。

选择 DSH 作为底座的关键理由：

1. `dsh-agent` / `dsh-agent-loop` / `dsh-session` 是库而非拓扑约束，kernel 部署在服务端即成为中心化控制面内核；
2. `dsh-exec-host` 是执行环境抽象接口，官方已提供 `dsh-exec-host-local` 与 `dsh-exec-host-ssh` 两种实现，"工具跑在远端机器"是 kernel 原生支持的模式，新增执行端类型只需实现接口，kernel 零改动；
3. 工具生态（`dsh-tools`、`dsh-tool-*`、`dsh-office-kit`、`dsh-cua`、`dsh-browser-use`、`dsh-mcp-client`）直接继承，无需重建企业能力面。

同时吸收 Pi Durable 的两条设计思想（仅思想，不引入代码）：

- **单提交线**：会话全部状态变更走一条原子提交序列，"只有已提交的状态才可被观察"，杜绝双事实源；
- **Durable task**：每次模型调用、每次工具执行都是带检查点的持久化任务，进程崩溃后从最近检查点续跑。

### 1.3 非目标

- 不实现跨企业的多租户 SaaS（本平台部署在企业内网，租户边界 = 企业）；
- 不在执行端保留任何模型推理能力（执行端不思考）；
- 不兼容 DSH 之外的 agent 框架（kernel 层锁定 DSH，执行端协议对框架无关）。

## 2. 总体架构

```text
┌──────────────────────────── 控制面（企业内网，集群部署）────────────────────────────┐
│                                                                                  │
│  Client Attach Gateway ──► Session Store（单写者 + 原子提交线 + attach 协议）      │
│           │                       ▲                                              │
│           ▼                       │                                              │
│  Control Plane API ──► Kernel Host Service（每活跃会话一个 DSH kernel 实例）        │
│  （认证/配额/审计）        │   ├─ dsh-agent / dsh-agent-loop                      │
│           │              │   ├─ dsh-session（transcript + checkpoint）           │
│           │              │   ├─ dsh-compaction / dsh-spill                       │
│           │              │   └─ Durable Task Scheduler（检查点续跑）              │
│           │              │                                                     │
│           │              ▼                                                     │
│           │       Execution Router（二维路由：能力信任级别 × 放置标签）            │
│           │              │                                                     │
│  Model Gateway ◄─────────┤（dsh-llm 服务端适配器，provider key 存于 Vault）       │
│  （流式 NDJSON）          │                                                     │
│                          ▼                                                     │
│              ┌─────────────────────────┐                                       │
│              │      ExecHost 层        │                                       │
│              │ ┌─────────────────────┐ │      ┌──────────────────────────┐    │
│              │ │ InProcessExecHost   │ │      │ Worker Registry &        │    │
│              │ │（可信能力，进程内）  │ │      │ Scheduler                │    │
│              │ ├─────────────────────┤ │      │ （标签/心跳/容量/租约/     │    │
│              │ │ ContainerExecHost   │ │      │  claim-release 队列）     │    │
│              │ │（沙箱容器，代码执行）│ │      └───────────▲──────────────┘    │
│              │ ├─────────────────────┤ │                  │ 出站长连接       │
│              │ │ ManagedWorkerExecHost├─┼──────────────────┘                  │
│              │ │（远程瘦执行端）      │ │                                       │
│              │ ├─────────────────────┤ │                                       │
│              │ │ SSHExecHost         │ │                                       │
│              │ │（dsh-exec-host-ssh）│ │                                       │
│              │ └─────────────────────┘ │                                       │
│              └─────────────────────────┘                                       │
│  Policy Enforcement Point（前置 DLP / 工具策略 / 审批工作流）                      │
│  Audit Service（不可变审计日志）   Artifact Store（对象存储，产物旁路）             │
└──────────────────────────────────────────────────────────────────────────────────┘
                     │                                │
        ┌────────────┼────────────┐                   │
        ▼            ▼            ▼                   ▼
   沙箱容器池    无头 worker 池   桌面执行端       对象存储
  （代码执行）  （GPU/构建机）  （用户 PC，瘦模式）  （截图/大文件）
```

### 2.1 执行端类型

| 执行端 | ExecHost 实现 | 承载能力 | 信任级别 |
|---|---|---|---|
| 服务端进程内 | InProcessExecHost | 可信能力（知识检索、文档生成等已审计工具） | 高 |
| 沙箱容器 | ContainerExecHost（基于 `dsh-sandbox`） | 不可信代码执行、技能包脚本 | 隔离 |
| 无头 worker | ManagedWorkerExecHost | GPU 推理预处理、重型构建、部门共享机任务 | 中 |
| 桌面执行端 | ManagedWorkerExecHost | 本地文件、终端、git、浏览器、电脑操作（CUA） | 中 |
| SSH 主机 | SSHExecHost（`dsh-exec-host-ssh`） | 存量/临时主机，运维场景 | 中 |

所有执行端共同遵守：**不持有模型凭证、不运行 agent loop、不持久化会话状态**。

## 3. 核心设计

### 3.1 会话状态：单提交线（Single Commit Line）

会话状态由三类记录组成，全部经由 Session Store 的一条原子提交序列写入：

- **Entry（不可变 transcript 记录）**：用户消息、模型响应、工具结果、系统提示变更、reset 标记。模型可见范围 = 最近一次 reset 之后的 entry 序列；
- **Document（类型化 JSON 状态）**：会话的 agent 配置（模型、思考级别、工具集）、provider 会话标识、运行中状态、排队输入、用量累计；
- **Task（持久化状态机）**：模型调用（generation）、单次工具执行（tool），每步推进前写检查点。

提交规则：

1. 任何状态变更通过 `commit(tx)` 完成，tx 内可追加 entry、修改 document、创建 task，要么全部落库要么全部不落；
2. 只有已提交的内容对 attach 的客户端可见（消除"内存态"与"持久态"两个事实源）；唯一的例外是**流式预览**：内核 `agent/assistant-stream` 的正文/思考增量经控制面 `stream` 帧实时下发，标注为未提交内容，回合结束后由提交条目取代，不参与续传、去重与回放，也不作为任何判断依据；
3. 单写者：一个会话同一时刻只有一个 kernel 实例持有写权；其他进程以只读或 steer 模式 attach；
4. 崩溃恢复：进程重启后打开存储，扫描未终结 task，从最近检查点续跑；崩溃时正在进行中的模型请求计为一次失败尝试，按重试策略处理，连续失败则终结该 run 并记录原因。

存储后端：接口保持最小化（append entry / read entries / CAS document / put-task-checkpoint / scan-pending-tasks），默认实现 PostgreSQL（企业内网已有运维体系），保留 SQLite 实现用于开发与单机场景。

### 3.2 Kernel Host Service（KHS）

控制面核心服务，职责：

- 会话生命周期：创建、恢复、分叉、关闭、归档；
- 每活跃会话加载一个 DSH kernel 实例（组合 `dsh-agent`、`dsh-agent-loop`、`dsh-session`、`dsh-compaction`、`dsh-spill`、`dsh-system-prompt`）；
- 空闲会话 kernel 逐出（状态已全部落库，逐出无损）；下次激活时从 Session Store 重建；
- 水平扩展：会话按一致性哈希分配到 KHS 实例；实例宕机时其他实例接管其会话（单写者锁 + 检查点续跑保证安全）；
- 与 Model Gateway 之间走流式 NDJSON，支持取消传播（客户端取消 → kernel 取消 → 模型请求 abort）。

kernel 配置即数据：会话的模型选择、工具集、技能集、工作目录声明存为 Document，每次 run 开始时从 Document 解析并校验（策略见 3.5），不允许客户端直接传 kernel 构造参数。

Provider 注册、模型目录（上下文/输出上限）、成员可见性、凭证存储与网关配置同步的详细契约见 [`管理端WEB功能详细设计.md`](管理端WEB功能详细设计.md) 第 6 章「模型网关与配额（Provider 与模型管理）」。

### 3.3 执行路由：二维路由

路由决策 = 能力信任级别（怎么隔离）× 放置标签（去哪执行），两个维度是 AND 关系，均为服务端策略，**永远不是模型参数**。

```text
route(capability_ref, session_context) -> ExecHost 实例

1. 查 capability registry：
   - 未注册的能力 → 拒绝（fail-closed）
   - trusted     → InProcessExecHost
   - code        → ContainerExecHost
   - device      → ManagedWorkerExecHost（需放置标签解析）
2. 放置标签解析（仅 device 类）：
   - session 声明 placement = { pool: "gpu" }        → 调度到 GPU worker 池
   - session 声明 placement = { desktop: user_id }   → 调度到该用户在线桌面
   - 无声明 → 默认池或拒绝（按能力配置）
3. 调度器在目标池内执行 claim（见 3.4），返回绑定的 worker 连接
```

capability registry 是服务端配置（版本化管理），新增能力必须显式登记信任级别与允许的放置范围，否则不可调用。

### 3.4 瘦执行端（Managed Worker）与调度

#### 3.4.1 Worker 协议 v1

Worker 是哑执行进程，通过**出站 WebSocket**（TLS 1.2+）连接控制面， NAT/防火墙后可直接接入，无入站端口要求。消息类型：

| 方向 | 消息 | 说明 |
|---|---|---|
| worker→cp | `register` | workerId、名称、标签（pool/os/gpu/部门）、能力清单（可执行的工具命名空间）、容量（并发槽位数） |
| worker→cp | `heartbeat` | 周期上报；连接即在线状态，断连即下线，无需额外健康检查 |
| cp→worker | `invoke` | 工具调用：callId、工具名、参数、超时、取消令牌 |
| worker→cp | `result` / `error` | 结构化结果；大产物只回传 Artifact Store 引用（见 3.6） |
| worker→cp | `progress` | 长任务进度事件（可选） |
| cp→worker | `cancel` | 取消指定 callId |
| worker→cp | `ack` | invoke/cancel 确认 |

语义约束：

- `invoke` 幂等键 = callId，worker 对重复 callId 返回首个结果（网络重试安全）；
- worker 不感知会话：invoke 只携带工具调用本身与最小上下文（工作目录句柄、环境变量白名单），**不携带 transcript**；
- 凭证隔离：worker 不持有任何模型/MCP 凭证；需要访问内部资源的工具，由控制面签发工具级短期令牌（单工具、单会话、分钟级 TTL）。

#### 3.4.2 注册中心与调度器

- Registry：维护 worker 注册表（标签、能力、容量、状态），连接生命周期即 worker 生命周期；
- Scheduler：每个放置标签一个逻辑队列；Execution Router 提交执行请求 → Scheduler 在匹配池内按公平性策略（用户配额 → 会话优先级 → FIFO）选择 worker → 原子 claim（占用一个槽位，带租约）→ 下发 invoke；
- 租约：claim 默认 30s 心跳续租，worker 断连或租约过期自动 release，任务标记失败并回报 kernel（由 durable task 重试策略决定是否换 worker 重试）；
- 容量治理：池级并发上限、用户级并发上限、排队上限与排队超时，均为管理台可配置项。

#### 3.4.3 Worker 工具运行时

Worker 端复用 DSH 工具实现（`dsh-tools`、`dsh-fs`、`dsh-cua`、`dsh-computer-use`、`dsh-browser-use`、`dsh-mcp-client`），但**以独立宿主进程运行，不加载 kernel**。启动时声明本机可提供的能力命名空间（如 `fs.*`、`bash.*`、`browser.*`、`cua.*`），控制面按声明路由。桌面执行端与无头 worker 使用同一二进制，差异仅在标签与启用的能力集。

### 3.5 策略执法点（PEP）

所有策略在控制面单点执法，四处拦截：

1. **上下文前置拦截**：entry 进入模型请求前，按策略扫描（DLP 规则、敏感文件模式、注入检测），违规内容阻断或脱敏并记录审计；
2. **工具调用拦截**：kernel 产出工具调用 → PEP 校验（能力是否允许该用户/该会话/该放置目标）→ 需要审批的调用转入审批工作流（基于 `dsh-user-approval` 服务端托管，审批人可为会话所有者或其代理人，超时策略可配）；
3. **路由拦截**：二维路由的 fail-closed（未注册能力拒绝、未验证放置拒绝）；
4. **出网拦截**：沙箱容器与 worker 的出网流量经 egress 代理，拒绝私网与未授权目标（代码执行类强制，设备类按策略）。

### 3.6 审计与产物

- **审计日志**：因 loop 集中，每次模型请求、每次工具调用（含参数摘要与结果摘要）、每次审批决策、每次策略拦截天然经过控制面，写入不可变审计流（append-only，支持导出到企业 SIEM）。审计是架构的副产品，不依赖执行端回传的诚实性；
- **产物旁路**：截图、大文件、构建产物不经过工具调用通道。worker/容器直传 Artifact Store（预签名 URL，工具级短期令牌授权），工具结果只携带 `artifact_ref`（id、摘要、大小、MIME）。客户端展示时经控制面鉴权代理回源。保留期与存储配额按池/用户配置。

### 3.7 协作模型

- **Attach 协议**：客户端通过 WebSocket attach 到会话，订阅提交序列（entry/document/task 事件流），提交输入（submission）进入会话 inbox 排队；
- **多人 steer**：会话权限模型 owner / editor / viewer。owner 与 editor 可提交输入与审批，viewer 只读。多人同时 steer 时 submission 按到达顺序进入单提交线，天然串行化；
- **分叉**：基于 `dsh-session` 的 fork 能力，从任意 entry 创建分支会话（共享前缀引用，写时复制），用于"换个思路重试"而不污染原会话；
- **移交**：owner 可将会话所有权移交给同事，附接管说明（自动生成的会话摘要）；移交动作本身是一条 entry，可审计；
- **共享资源**：技能包、知识库、提示词资产在服务端注册中心统一管理，会话按策略挂载（只读引用），版本化，引用即审计。

### 3.8 个人模式（例外通道）

- 会话级 `execution_mode`：`managed`（默认，脑在控制面）/ `local`（厚模式，脑在用户设备）；
- `local` 模式仅允许：设备归属人本人发起、管理员策略未禁用、会话标记为"个人"；
- `local` 模式的会话事件仍需投影回控制面（只读视图 + 审计水位线），但明确标注"审计完整性低于 managed"；
- 管理员可全局禁用 `local` 模式；新架构下该模式是过渡与例外，不是主路线。

## 4. 关键流程

### 4.1 一次含远程工具调用的 turn

```text
用户客户端                KHS(kernel)              Router/Scheduler         Worker
    │  submit(input)         │                        │                      │
    │───────────────────────►│ commit: pi.user        │                      │
    │                        │ task: generation ─────►│ Model Gateway        │
    │                        │ commit: assistant(工具调用)                    │
    │                        │ PEP 校验/审批           │                      │
    │                        │ route(device, pool=gpu) │                      │
    │                        │───────────────────────►│ claim(租约)          │
    │                        │                        │──invoke(callId)─────►│
    │                        │                        │                      │ 本地执行
    │                        │                        │  (大产物→Artifact Store)
    │                        │                        │◄────result(ref)──────│
    │                        │◄──commit: tool-result──│ release              │
    │  entry 事件流           │ task: generation ─────►│                      │
    │◄────────────────────── │ commit: assistant(回答)│                      │
```

### 4.2 Worker 断连与恢复

1. 连接断开 → Registry 标记下线，该 worker 所有租约过期；
2. 进行中的 invoke 标记失败 → kernel 侧对应 durable task 进入重试策略（可换池内其他 worker 重试，幂等由 callId 保证）；
3. worker 重连 → 重新 register（同 workerId），恢复容量；**不恢复任务**（任务归属权在控制面，这是与厚边缘模式的本质区别）。

### 4.3 KHS 实例宕机

1. 会话单写者锁过期 → 健康实例接管；
2. 打开 Session Store → 扫描未终结 task → 从检查点续跑；
3. 崩溃时进行中的模型请求计为失败尝试，按重试策略重试或终结；
4. 客户端 attach 自动重连到新实例，从最后可见提交序号继续订阅。

## 5. 实施任务

> 工作量单位为 人周（pw），含联调不含评审。阶段间有依赖的任务在"依赖"列标注。

### 阶段 0：技术验证（3 pw）

| # | 任务 | 产出物 | 验收标准 |
|---|---|---|---|
| 0.1 | DSH kernel 无头服务端托管 PoC：单进程加载 `dsh-agent`+`dsh-session`，跑通"输入→模型→工具→回答"全链路 | 可运行 PoC | 无 UI 完成一个完整 turn，会话状态全部落库 |
| 0.2 | ExecHost 扩展点验证：实现最小 WebSocket ExecHost（invoke/result/cancel 三种消息），对端为 50 行哑 worker | 接口定义草案 + PoC | kernel 无修改完成远程工具调用；kill worker 后 kernel 收到结构化错误 |
| 0.3 | 单写者 Session Store PoC：原子提交 + 崩溃续跑 | PoC + 故障注入脚本 | kill -9 后重启，run 从检查点续跑，无重复 entry |

### 阶段 1：控制面内核服务化（14 pw）

| # | 任务 | 依赖 | 产出物 | 验收标准 |
|---|---|---|---|---|
| 1.1 | Session Store 正式实现：entry/document/task 三类记录、单写者锁、原子提交、PostgreSQL 适配器 | 0.3 | 存储服务 + schema 迁移 | 并发提交无交错；锁过期接管安全；10 万 entry 会话读写达标（P95 读 < 50ms） |
| 1.2 | Durable Task Scheduler：检查点、续跑、模型请求失败尝试计数与重试策略 | 1.1 | 调度器模块 | 故障注入（杀进程/断网/模型超时）下恢复行为符合 3.1 第 4 条 |
| 1.3 | Kernel Host Service：会话生命周期、kernel 实例池、空闲逐出、一致性哈希分片 | 1.1 | KHS 服务 | 1000 空闲会话内存水位达标；实例宕机会话被接管且续跑 |
| 1.4 | Model Gateway：provider key 入 Vault、`dsh-llm` 服务端适配、流式 NDJSON、取消传播、用户级速率限制 | — | 网关服务 | key 不出现在任何 kernel/worker 配置中；取消端到端 < 1s 生效 |
| 1.5 | Client Attach 协议：WebSocket 订阅提交序列、submission 排队、只读模式、断线续传（按提交序号） | 1.1 | 协议文档 v1 + 服务端 | 弱网重连无重复/丢失事件；只读客户端任何写操作被拒 |
| 1.6 | 会话分叉与 reset：基于 `dsh-session` fork，写时复制前缀 | 1.1 | 分叉 API | 分叉会话独立演进；原会话不受影响 |

### 阶段 2：执行面（16 pw）

| # | 任务 | 依赖 | 产出物 | 验收标准 |
|---|---|---|---|---|
| 2.1 | Capability Registry 与二维路由：能力注册表（配置化、版本化）、信任级别 × 放置标签路由、fail-closed | 1.3 | 路由模块 + 注册表 schema | 未注册能力调用被拒并审计；路由决策全部可审计 |
| 2.2 | Worker 协议 v1 与 Registry：register/heartbeat/invoke/result/cancel，连接即状态 | 0.2 | 协议文档 + Registry 服务 | worker 断连 30s 内下线；重复 callId 幂等 |
| 2.3 | Scheduler：标签队列、公平性策略、claim/release、租约与自动回收 | 2.2 | 调度器 | 配额超限排队行为正确；租约过期自动 release 并触发任务重试 |
| 2.4 | ManagedWorkerExecHost：实现 `dsh-exec-host` 接口，对接 Router/Scheduler，超时与取消传播 | 2.1, 2.3 | ExecHost 实现 | kernel 侧零感知远程执行；取消端到端生效 |
| 2.5 | Worker Agent 二进制：复用 `dsh-tools`/`dsh-fs`/`dsh-cua`/`dsh-browser-use`，能力声明启动项，无 kernel | 2.2 | 跨平台 CLI（macOS/Linux/Windows） | 单一二进制按标签扮演桌面端/无头节点；不加载任何 kernel 包（依赖扫描验证） |
| 2.6 | ContainerExecHost：`dsh-sandbox` 容器池、镜像策略、egress 代理、并发与排队上限 | 2.1 | 容器执行后端 | 容器内无法访问 Docker socket 与私网；超限排队/拒绝行为正确 |
| 2.7 | Artifact Store：预签名上传、工具级短期令牌、鉴权回源代理、保留策略 | — | 对象存储服务 | 大产物不经过 invoke/result 通道；令牌过期无法上传/下载 |

### 阶段 3：治理（10 pw）

| # | 任务 | 依赖 | 产出物 | 验收标准 |
|---|---|---|---|---|
| 3.1 | PEP-上下文拦截：DLP 规则引擎、敏感内容阻断/脱敏、注入检测 | 1.3 | 策略引擎 + 规则配置 | 规则命中阻断并留痕；误报可申诉放行（留痕） |
| 3.2 | PEP-工具审批：审批工作流服务端托管（基于 `dsh-user-approval`）、审批人/代理人/超时策略 | 2.1 | 审批服务 + 客户端交互 | 未审批调用不执行；审批决策全部审计 |
| 3.3 | 审计服务：append-only 审计流、查询 API、SIEM 导出 | 1.3 | 审计服务 | 抽样核对：任意工具调用可在审计流中完整还原（谁/何时/参数摘要/结果摘要/审批链） |
| 3.4 | 凭证体系：provider/MCP 凭证入 Vault；worker 工具级短期令牌签发服务 | 1.4, 2.5 | 令牌服务 | 渗透测试：worker 被攻陷无法获取模型凭证与横向资源 |
| 3.5 | 配额体系：用户/团队 token 配额、并发配额、存储配额，管理台配置 | 1.4, 2.3 | 配额模块 | 超限行为（拒绝/排队/降速）按配置生效 |
| 3.6 | 管理台 v1：worker 池管理、会话查看（只读）、策略与配额配置、审计查询 | 3.3, 3.5 | Web 管理台 | 管理员可完成日常治理操作闭环 |

### 阶段 4：协作（8 pw）

| # | 任务 | 依赖 | 产出物 | 验收标准 |
|---|---|---|---|---|
| 4.1 | 会话权限模型：owner/editor/viewer，attach 时鉴权 | 1.5 | 权限模块 | 越权操作全部被拒并审计 |
| 4.2 | 多人 steer：submission 串行化、输入冲突提示、在线成员可见 | 4.1 | 协作功能 | 两人同时提交不丢不乱；viewer 实时只读跟随 |
| 4.3 | 会话移交与接管摘要：所有权转移、自动生成接管摘要 entry | 4.1 | 移交 API + 摘要生成 | 移交后原 owner 降为 viewer；接管人可基于摘要续作 |
| 4.4 | 共享资源注册中心：技能包/知识库/提示词资产的服务端注册、版本化、按策略挂载 | 2.1 | 注册中心 + 挂载机制 | 会话引用资源版本可追溯；未授权资源不可挂载 |
| 4.5 | 会话分享链接：只读分享（带过期与水印） | 4.1 | 分享功能 | 过期链接失效；分享访问留痕 |

### 阶段 5：个人模式收敛与迁移（7 pw）

| # | 任务 | 依赖 | 产出物 | 验收标准 |
|---|---|---|---|---|
| 5.1 | `execution_mode` 开关与策略：managed 默认、local 例外、管理员可全局禁用 | 2.4 | 策略配置 | 禁用后 local 会话无法创建 |
| 5.2 | 桌面客户端改造：attach 到控制面（managed 模式 UI）、本地 kernel 移除、本地工具层保留为 worker 模式 | 2.5, 4.1 | 新版桌面客户端 | 桌面端依赖扫描无 kernel 包；本地文件/终端/CUA 经 managed 模式可用 |
| 5.3 | 存量会话迁移：历史会话格式经 `dsh-session-format` 迁移链升级后导入 Session Store | 1.1 | 迁移工具 + 回滚方案 | 抽样会话迁移后完整可续作；失败可回滚 |
| 5.4 | local 模式审计水位线：投影只读视图 + 完整性标注 | 5.1 | 投影通道 | 管理台可区分 managed/local 会话审计等级 |
| 5.5 | 文档与运维手册：部署拓扑、HA 方案、故障演练手册 | 全部 | 运维文档 | 完成一次控制面宕机故障演练，RTO 达标 |

### 里程碑汇总

| 里程碑 | 内容 | 累计工作量 |
|---|---|---|
| M1（阶段 0-1） | 控制面内核可用：服务端跑通完整会话生命周期 | 17 pw |
| M2（阶段 2） | 执行面完整：四类执行端接入，远程瘦 worker 上线 | 33 pw |
| M3（阶段 3） | 治理闭环：PEP/审计/凭证/配额/管理台 | 43 pw |
| M4（阶段 4-5） | 协作与个人模式收敛，存量迁移完成 | 58 pw |

## 6. 风险与权衡

| 风险 | 影响 | 缓解 |
|---|---|---|
| 控制面成为单点 | 宕机 = 全员停摆 | KHS 无状态化（状态在 Session Store）+ 多实例 + 单写者锁接管；阶段 5.5 故障演练强制达标 |
| DSH 处于 rc 阶段，API 可能变动 | 升级成本 | kernel 组合层集中在 KHS 一处封装；锁定版本 + 升级前跑会话回放测试集 |
| 工具输出全部流经控制面 | 带宽/存储压力 | Artifact Store 旁路（3.6）为强制路径；结果摘要截断策略 |
| 远程执行 RTT 增加 | 交互延迟感 | 进度事件流式回传；同池就近调度；重型任务本就不是交互路径 |
| local 模式成为治理缺口 | 审计弱化 | 默认禁用倾向、显式审计等级标注、管理员一键禁用（5.1/5.4） |
| 双栈（Python 控制面服务 + Node kernel）运维复杂 | 运维成本 | 明确分工：Node = kernel 与执行，Python/其他 = 业务控制面；协议面文档化且版本化 |

## 7. 验收指标（上线门槛）

1. 任意工具调用可在审计流中完整还原（抽样 100% 命中）；
2. 控制面单实例宕机，受影响会话 60s 内接管续跑；
3. worker 断连任务自动重试成功率 ≥ 99%（幂等保障下无重复副作用）；
4. 模型凭证在 kernel/worker/客户端配置与内存转储中零出现；
5. 10 万 entry 会话 attach 首屏 < 2s，事件流 P95 延迟 < 200ms；
6. 多人 steer 1000 次并发 submission 无丢失、无乱序。
