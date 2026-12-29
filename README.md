# pobuddy-dsh

企业级 Agent 管控平台的控制面实现，以 [DeepSeek Harness](https://www.npmjs.com/org/deepseek-ai) 为内核底座。

目标架构、执行路由、治理与协作模型已在设计文档中定义，本文只记录**实现状态、运行方式与验收入口**：[`design/enterprise-agent-platform-on-dsh.md`](design/enterprise-agent-platform-on-dsh.md)；管理端实现契约见 [`design/管理端WEB功能详细设计.md`](design/管理端WEB功能详细设计.md)，端侧实现契约见 [`design/端侧APP详细设计.md`](design/端侧APP详细设计.md)。

**当前里程碑：M1（设计文档阶段 0 + 阶段 1）** —— 控制面内核可用：单提交线会话状态、崩溃续跑、内核托管、模型网关、接入协议、分叉与 reset。

在此之上已落地**管理控制台 v1 与治理域台账**（阶段 3 主线）：RBAC、策略版本化、DLP/egress 检查、配额令牌桶、审批 fail-closed、只读投影、审计查询与 SIEM 导出，以及 14 个板块的 Web 管理台（含连接器 / MCP 与专家 / Agent）。
端侧以 **WebUI 测试形态**同源托管在 `/app`（默认关闭；Electron 壳只提供窗口与安全基线，加载同一地址），覆盖 [`design/端侧APP详细设计.md`](design/端侧APP详细设计.md) 第 2 章会话工作台与第 7 章全局状态；设备准入、OIDC、附件与产物、本机执行端、会话内审批未启用，见 T9；端侧入口与浏览器入口未分离的暴露面问题见 T10。
尚未落地的部分：阶段 2 执行面（容器/Managed Worker 路由调度，含技能脚本沙箱）、模型短期票据（T8 剩余项）、provider 凭证入 Vault、产物对象存储的 S3/MinIO 后端与 Office 高保真预览侧车（Spec 降级预览已交付）；连接器 / 专家 / 技能包已按组交付，四维配额已在网关出口强制（X2），产物旁路存储、下载链路与 PPTX/DOCX/XLSX 生成、跨轮改稿已交付（见「产物链与 Office 文档」），残余项见 [`design/TODO-agent-capabilities.md`](design/TODO-agent-capabilities.md) 与 [`design/TODO.md`](design/TODO.md)（Office 余项为 T16–T18）。

## 一条命令验收

```bash
pnpm install
pnpm verify:m1      # 逐条跑 M1 验收矩阵并打印 PASS/FAIL
pnpm test           # 全量测试（281 项通过 / 3 项跳过；配置 POBUDDY_TEST_MYSQL_URL 后 284 项通过）
pnpm typecheck      # 全量类型检查
pnpm check:dsh      # DSH 依赖面校验（升级前必跑）
```

## 快速开始

```bash
# 一条命令起控制面（8787）+ 模型网关（8788）；Ctrl+C 同时关闭两侧
# 默认监听 0.0.0.0（局域网可访问）；只在本机使用时加 POBUDDY_HOST=127.0.0.1
POBUDDY_DATA_DIR=./.data \
POBUDDY_SECRET_KEY=$(openssl rand -hex 24) \
pnpm dev                                      # 需要改代码自动重启时用 pnpm dev:watch
```

也可以分两个终端启动，便于单独调参：

```bash
# 终端 1：控制面（含管理台与治理台账）
POBUDDY_DATA_DIR=./.data \
POBUDDY_SECRET_KEY=$(openssl rand -hex 24) \
pnpm dev:control                              # 默认 0.0.0.0:8787；收回回环加 POBUDDY_HOST=127.0.0.1

# 终端 2：模型网关（唯一出模型口；模型目录与密钥从控制面拉取）
POBUDDY_CONTROL_PLANE_URL=http://127.0.0.1:8787 \
pnpm dev:gateway                              # 默认 0.0.0.0:8788；同上
```

打开 `http://127.0.0.1:8787/admin` → 「模型网关与配额」：在「模型配置」Tab 新建模型，同一表单里填写模型 ID（LLM API 的 `model` 传参）、上下文 / 最大输出，并选择或就地新建 Provider 接入（接入地址 + API Key）→ 测试连接 → 设置可见性。配额、用量对账与留档分别在其余 Tab。完成后再建会话：

```bash
# 建会话（模型必须是目录里已授权且就绪的模型）
curl -sX POST localhost:8787/sessions \
  -H 'content-type: application/json' \
  -d '{"model":"prov-deepseek/deepseek-flash","cwd":"/tmp","tools":[]}'

# 提交输入（turn 结果通过 attach 事件流观察）
curl -sX POST localhost:8787/sessions/<id>/submit \
  -H 'content-type: application/json' -d '{"text":"你好"}'

# 只读/协作接入
websocat ws://127.0.0.1:8787/attach   # hello → submit / resume / cancel
```

没有 API key 时，测试用 `ScriptedUpstream`（确定性脚本化上游）跑通完整 turn，因此**全部验收都不依赖外网**。

## Docker Compose 部署（server 侧）

编排 MySQL 8.4 + 控制面 + 模型网关三个节点：会话日志与治理台账都落 MySQL，内核 `kernel-sessions` 与 Provider 密钥文件落 `pobuddy-data` 命名卷。

```bash
cp .env.example .env          # 修改全部 change-me 值（管理令牌 / 加密密钥 / 数据库口令）
docker compose up -d --build  # 等价 pnpm docker:up
docker compose ps             # 等三个服务 healthy
docker compose logs -f control-plane model-gateway   # 等价 pnpm docker:logs
docker compose down           # 数据保留在 mysql-data / pobuddy-data 卷
```

- 控制面 `http://localhost:8787`（管理台 `/admin`），网关 `http://localhost:8788`；MySQL 只在 compose 网络内可达，不映射宿主端口。
- 首次启动自动建表（`pobuddy_session_journal`、`pobuddy_governance_snapshot/_audit/_export`），没有手工迁移步骤；后续升级推荐使用下方「一键更新部署」，避免手工重建时误动 MySQL。
- 不想用 Compose 时，给控制面设置 `POBUDDY_SESSION_STORE=mysql` 与 `POBUDDY_MYSQL_URL`（或 `POBUDDY_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE`），同样的建表逻辑会在启动时执行。
- 多实例：多个控制面副本指向同一 MySQL 时，会话写权仍由纪元接管；治理台账使用版本化快照 + 乐观并发，每个管理端/端侧请求前对齐最新版本，不会相互覆盖。
- 说明：会话日志仍是 append-only 全量回放（进程启动时重建内存态），百万级条目下的启动与首屏基准仍按 T5 跟踪；内核自身 `session/event` 的第二存储问题仍是 T1。

### 一键更新部署（推荐）

更新已部署服务器时，不需要手动 `git pull` + `docker compose build`。仓库内的 `scripts/deploy-server.sh` 从本机通过 SSH 完成：快进拉取 `origin/master` → 重建 control-plane / model-gateway 镜像 → 用 `--no-deps` 只重建两个应用容器 → 只读健康检查 → 失败自动回滚。脚本不执行任何数据库命令，不重启 MySQL，也不删除或重建数据卷。

前提：改动已 push 到 `origin/master`；服务器上的部署目录工作区干净；本机可用 SSH 登录服务器（默认密钥 `~/tencloud.pem`，或 `expect`/`sshpass` + 密码）。默认目标为 `ubuntu@122.51.41.66:/home/ubuntu/pobuddy`，可用环境变量覆盖。

```bash
# 默认部署 ubuntu@122.51.41.66:/home/ubuntu/pobuddy 的 origin/master（密钥 ~/tencloud.pem）
bash scripts/deploy-server.sh

# 使用其它密钥
DEPLOY_KEY=/path/to/key bash scripts/deploy-server.sh

# 密码方式（需要 expect 或 sshpass；长期建议配 SSH 密钥）
DEPLOY_PASSWORD='***' bash scripts/deploy-server.sh

# 代码没变但需要强制重建镜像
DEPLOY_FORCE=1 bash scripts/deploy-server.sh

# 已经在服务器上时本地执行
DEPLOY_LOCAL=1 bash scripts/deploy-server.sh
```

可用环境变量：`DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_DIR` / `DEPLOY_BRANCH` / `DEPLOY_KEY` / `DEPLOY_PASSWORD` / `DEPLOY_SUDO` / `DEPLOY_FORCE` / `DEPLOY_LOCAL`。

- 测试机 `ubuntu` 账号不在 docker 组，脚本默认 `DEPLOY_SUDO=1`，在服务器侧通过免密 `sudo -n docker` 调用 Docker；账号已在 docker 组时设 `DEPLOY_SUDO=0`。
- 部署前校验 MySQL 容器存在且 healthy；`--no-deps` 保证更新过程不启动、停止或重建 MySQL。
- 构建阶段包含 `pnpm typecheck` 与镜像构建，失败时运行中的容器不受影响。
- 健康检查全部只读（控制面 `/healthz`、`/app/api/meta`，网关 `/healthz`），不做登录、不写审计；任一检查失败会用部署前镜像自动回滚。
- 成功后把 commit 与镜像 ID 记录到 `~/.local/state/pobuddy-deploy/last-deploy`，同版本重复执行会直接跳过；每次部署保留 `pobuddy-control-plane:rollback-<时间戳>` / `pobuddy-model-gateway:rollback-<时间戳>` 标签，磁盘紧张时手动清理旧标签即可。

MySQL 集成测试（无 MySQL 时自动跳过）：

```bash
export POBUDDY_TEST_MYSQL_URL='mysql://root:password@127.0.0.1:3306/pobuddy_test'
pnpm test:store:mysql        # 会话日志契约（含重启回放）
pnpm test:governance:mysql   # 治理台账契约 + 双实例共享/并发写入
pnpm test                    # 全量（崩溃续跑也会跑 MySQL 后端）
pnpm bench:audit             # 10 万条审计：分页 P95 与 NDJSON 导出均需 < 2s
```

## 管理控制台

控制面在同一端口下发管理台（默认 `http://127.0.0.1:8787/admin`），无独立前端构建步骤：静态 HTML/CSS/JS 由服务端读盘下发，`no-store` + 严格 CSP，无内联脚本。

```bash
pnpm dev:control                                               # 未配置令牌 → 启用开发演示账号
POBUDDY_ADMIN_TOKEN=$(openssl rand -hex 24) pnpm dev:control    # 生产形态：只认 break-glass 令牌
```

开发演示账号（仅 `devTokens` 开启时可用，登录框可一键填充）：

| 角色 | 成员 | 令牌 | 能力 |
|---|---|---|---|
| owner | 平台 Owner | `dev-owner-token` | 全部写操作、策略回滚、契约测试与升级 |
| admin | 治理管理员 | `dev-admin-token` | 除回滚/升级外的全部写操作 |
| member | 陈 | `dev-member-token` | 只读 + 审批决策 + 监管操作 |
| viewer | 观察者 | `dev-viewer-token` | 纯只读 |

管理台 13 个板块（治理概览、组织与成员、设备准入、Worker 池、能力路由、连接器 / MCP、策略与 PEP、模型网关、会话监管、审计与合规、共享资源、审批与产物、系统与运维）的板块划分、功能点与关键提示以 [`design/管理端WEB功能清单.md`](design/管理端WEB功能清单.md) 为准，本文不重复列举。

权限边界由服务端强制（不是 UI 隐藏）：越过清单 §12 边界的请求命中即 403 并写 `boundary.denied` 审计；`local` 会话只返回空投影并标注「不可信」。管理策略在控制面入口真实生效：`POST /sessions` 受只读降级、模型目录与可见性、个人模式门禁约束，提交同样经过 `guard.assertSubmit`。

模型接入（「模型网关与配额」板块，契约见 [`design/管理端WEB功能详细设计.md`](design/管理端WEB功能详细设计.md) 第 6 章）：

- **模型配置（目录 + Provider 合并）**：管理台把模型与所属 Provider 当作一个对象编辑；目录 ID 全局唯一、创建后不可改，另设「模型 ID」字段，网关调用 LLM API 时用它作为 `model` 传参（与目录 ID 解耦，便于同一上游模型登记多个别名）。上下文窗口与最大输出是硬约束，网关按此判断超限并截断 `max_tokens`。
- **Provider**：录入接入地址（https，回环允许 http）与 API Key；密钥只写不读，界面与审计只显示末 4 位。未配密钥或已停用的 Provider 视为未就绪。可在模型编辑表单里随模型一起修改。
- **可见性**：新建模型默认不授权；可设「全员可见」或勾选成员。撤销后该成员下一次提交被拒，不自动切换模型。
- **门禁**：`POST /sessions` 与 `submit` 会校验「模型存在 + 已启用 + Provider 就绪 + 成员已授权」，拒绝写 `model.select.denied` 审计。
- **网关**：只认目录模型 ID，Provider/地址/密钥全部来自控制面快照（etag + 最大陈旧期，超期返回 `GATEWAY_CONFIG_STALE` 503）；快照里的 `upstreamModel` 才是发给上游的 `model`。
- **分 Tab 呈现**：模型配置、配额、用量与对账、留档与凭证各自独立 Tab，不再堆在同一屏。
- **对账与留档**：会话侧与网关侧计数并列展示，超阈值告警；留档模式与位置可配。

验收：`packages/governance/src/service.test.ts`（25 项治理域断言）+ `packages/governance/src/store.test.ts`（3 项台账迁移与持久化）+ `packages/governance/src/store.contract.test.ts` / `store.mysql.test.ts`（内存/文件/MySQL 契约、双实例共享与引导竞争）+ `tests/e2e/admin-console.test.ts`（9 项 HTTP 断言）+ `tests/e2e/model-gateway-provider.test.ts`（5 项 Provider/目录/可见性与网关路由断言）。10 万条审计的分页/导出基准见 `scripts/bench-audit.ts`（P95 140ms / 导出 436ms，本机 MySQL 8.3）。

## 工具执行（G1–G4）

工具执行链路已落地，但**默认没有任何工具**：目录由部署显式注入，且工具名必须在治理域「能力与路由」登记为 `trusted` 才会被执行；未登记、已禁用、`code`/`device` 能力、高合规会话一律 fail-closed。跟踪文档见 [`design/TODO-agent-capabilities.md`](design/TODO-agent-capabilities.md)。

```bash
# 自检：进程内 echo 工具（只读、无副作用）
POBUDDY_TOOLS=echo POBUDDY_DATA_DIR=./.data POBUDDY_SECRET_KEY=$(openssl rand -hex 24) pnpm dev

# 登记能力（owner 令牌）
curl -sX POST localhost:8787/admin/api/capabilities \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"platform.echo","trustLevel":"trusted"}'

# 建会话时声明工具：模型拿到工具定义，tool-call 经 ExecHost 执行并落 tool.result
curl -sX POST localhost:8787/sessions \
  -H 'content-type: application/json' \
  -d '{"model":"prov-deepseek/deepseek-flash","cwd":"/tmp","tools":["platform.echo"]}'
```

- **会话级声明**：未在 `tools` 声明的工具对模型不可见；目录外的工具创建会话直接 400；目录未配置时非空声明同样 400。
- **执行**：`InProcessExecHost` 承载可信能力；执行结果投影为 `tool.result`（含 `callId/tool/ok/summary/errorCode`）。远程/容器执行端属 T6。
- **审批**：命中 `policies.approval`（`requireFor` 或 `toolPatterns`）时，当前 turn 在 `tools/pre-execute` 挂起（DSH `approval/request` 接缝），管理端 `POST /admin/api/approvals/:id/decide` 决策后恢复同一个调用；批准才执行，拒绝/超时/取消按 fail-closed 返回结构化错误，执行成功即写入 `redeemedAt`（一次性授权）。
- **审计**：`tool.authorize`（含挂起与恢复）/ `tool.result` / `approval.report` / `approval.decide` / `approval.timeout` / `approval.cancelled` 写入审计流（参数摘要脱敏、结果摘要截断）。
- **开关**：`system.featureFlags['tools.execute']` 显式置 `false` 后，携带工具集的会话创建被 403 拒绝（`ADMIN_POLICY_DENIED` 并审计）。
- **未交付**：`code`/`device` 执行端（T6）、模型短期票据（T8 剩余项）；四维配额已随目录快照在网关出口强制（session > member > model > org，超限 429 + `retry-after`，见 [`design/TODO-agent-capabilities.md`](design/TODO-agent-capabilities.md) §7.1），技能包、连接器与专家均已交付（见下节）。

## 连接器 / MCP（M1–M7）

外部工具经 MCP 接入后，与平台工具走同一条治理链：连接成功即按 `mcp__<serverName>__<rawName>` 登记为 `trusted` 能力，会话声明后才对模型可见；未登记、已停用、未连接、未授权一律 fail-closed。契约（字段、状态机、错误码）见 [`design/TODO-agent-capabilities.md`](design/TODO-agent-capabilities.md) §4.1。

```bash
# stdio 命令白名单（缺省只允许 node；逗号分隔）
POBUDDY_MCP_ALLOWED_COMMANDS=node POBUDDY_DATA_DIR=./.data pnpm dev

# 登记连接器（owner/admin 令牌；connectors:write）
curl -sX POST localhost:8787/admin/api/connectors \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"内部文档","serverName":"docs","transport":"stdio","command":"node","args":["/opt/mcp/docs.mjs"],"toolCallTimeoutMs":30000,"visibility":{"allMembers":true}}'

# 录入凭证（只写不读；token 也可换成 headers）
curl -sX PUT localhost:8787/admin/api/connectors/<id>/secret \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"token":"..."}'

# 测试连接（不改变状态）→ 连接（登记工具能力）
curl -sX POST localhost:8787/admin/api/connectors/<id>/probe -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN"
curl -sX POST localhost:8787/admin/api/connectors/<id>/connect -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN"

# 建会话时声明 MCP 工具
curl -sX POST localhost:8787/sessions -H 'content-type: application/json' \
  -d '{"model":"prov-deepseek/deepseek-flash","cwd":"/tmp","tools":["mcp__docs__search"]}'
```

- **管理台**：「执行面 → 连接器 / MCP」板块可登记/编辑、录入凭证、测试/连接/断开、授权成员、吊销与删除；凭证明文只出现在 SecretStore，界面与审计只有末 4 位提示。
- **凭证与令牌**：凭证存 `SecretStore`（`mcp-connector/<id>`）；每次调用签发 60 秒一次性工具令牌，审计只记 `tokenId`，不记令牌本身。
- **生命周期**：`probe` 只探测并回写工具清单（不改状态）；`connect` 登记能力；`disconnect` 保留工具但受理返回 `CONNECTOR_NOT_CONNECTED`；停用/吊销/删除先断开再下线能力。成员在端侧「断开」只影响本人（`CONNECTOR_NOT_AUTHORIZED`）。
- **错误码**：`CONNECTOR_NOT_FOUND` 404、`CONNECTOR_DISABLED`/`CONNECTOR_NOT_CONNECTED` 409、`CONNECTOR_NOT_AUTHORIZED` 403、`MCP_TIMEOUT` 504、`MCP_ABORTED` 400、`MCP_TOOL_FAILED` 502；全部落 `tool.result.errorCode` 并审计。
- **验收**：`packages/dsh-kernel/src/mcp.test.ts`（5）+ `tests/e2e/mcp-connector.test.ts`（4），后者纳入 `pnpm verify:m1` 的 `M1–M7` 行；`tests/e2e/client-app.test.ts` 额外校验端侧静态资源白名单无漏登记。

## 技能包 / SKILLS（S1–S7）

技能包把固定方法写成 `SKILL.md`；管理端登记后按成员/团队授权，会话挂载后才对模型可见。正文按内容寻址存储（`sha256` 根），加载时重算校验和并验签，篡改 fail-closed；默认锁定版本，升级/回滚需显式确认影响面。随代码包发布的内置技能（`scope: 'builtin'`）是例外：不看授权与挂载，已发布即进入每个会话的技能目录。

```bash
# 登记技能包（owner/admin；resources:write）
curl -sX POST localhost:8787/admin/api/skills \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"version":"1.0.0","status":"published","markdown":"---\nname: weekly-report\ndescription: 汇总一周警情并生成周报\n---\n\n# 步骤\n1. ...","visibility":{"allMembers":true}}'

# 新建会话时挂载（默认锁定当前版本）
curl -sX POST localhost:8787/app/api/sessions \
  -H 'x-pobuddy-user: u-chen' -H 'content-type: application/json' \
  -d '{"model":"prov-deepseek/deepseek-flash","skills":["<resourceId>"],"skillMode":"locked"}'

# 发布新版本（有受影响会话时必须 acknowledge）
curl -sX POST localhost:8787/admin/api/skills/<id>/versions \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"version":"1.1.0","markdown":"...","acknowledge":true}'

# 校验与回滚
curl -s localhost:8787/admin/api/skills/<id>/verify -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN"
curl -sX POST localhost:8787/admin/api/skills/<id>/rollback \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"version":"1.0.0","acknowledge":true}'
```

- **可见性**：未授权技能不返回、不占位；越权挂载 403 并落 `resource.mount` denied 审计。
- **内置技能**：随代码包发布、不属任何成员，不看挂载与授权；新建会话自动声明 `skill` 并带上清单，端侧目录标「内置 · 免挂载」且不提供挂载动作。与同名挂载并存时按 `builtin > mount` 只保留一条。
- **挂载**：`POST /app/api/sessions` 支持 `skills[]` 与 `skillMode`（`locked` 默认 / `follow-latest`）；创建后挂载走 `POST /app/api/resources/:id/mount`，卸载走 `/unmount`。端侧「技能」页按全部/已挂载筛选，展示版本、文件与升级提示；会话详情侧栏列出已挂载资源。
- **模型加载**：不挂 `dsh-tool-skill`，只给有可用技能（内置或已挂载）的会话追加 `skill` 工具；模型按名称加载正文，输出带版本与校验和。未挂载/未授权返回 `SKILL_NOT_MOUNTED` / `SKILL_NOT_AUTHORIZED`，内容或签名不一致返回 `SKILL_INTEGRITY_FAILED`。
- **升级语义**：发布新版本/回滚只切换当前版本与 `follow-latest` 挂载，`locked` 挂载不变；有受影响会话时先返回 `detail.affectedSessions`，未确认不落库、不逐出内核。
- **隔离**：没有容器沙箱，含脚本扩展名的技能包默认拒绝登记（`SKILL_SCRIPTS_DISABLED`）；`POBUDDY_SKILL_ALLOW_SCRIPTS=1` 仅限受信环境。技能包内脚本永不执行，模型只能读取正文。
- **管理台**：「共享资源」板块拆分技能包台账与其他资源，支持登记、发版、回滚、校验、编辑授权与调用方式、正文预览。
- **验收**：`packages/governance/src/skill-package.test.ts`（8）、`packages/dsh-kernel/src/skills.test.ts`（4）、`tests/e2e/skills.test.ts`（7，覆盖登记→发布→挂载→加载、内置技能免挂载与开关关闭、团队授权、升级确认与锁定/最新、创建后挂载与卸载、脚本拒绝与目录外技能拒绝）。

## 专家 / 自定义 Agent（E1–E8）

专家是「可发布的会话预设」：系统提示 + 模型 + 工具/技能/知识绑定 + 开场信息。发布冻结为不可变版本；创建会话时锁定版本写入 Session Document，升级与下架只影响新会话。契约见 [`design/端侧APP详细设计.md`](design/端侧APP详细设计.md) §4.9。

```bash
# 创建草稿（管理端；experts:write）
curl -sX POST localhost:8787/admin/api/experts \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"displayName":"治安态势分析","category":"治安管理","sortOrder":10,"visibility":{"allMembers":true},"config":{"modelId":"prov-deepseek/deepseek-flash","systemPrompt":"你是治安态势分析专家……","skills":[],"knowledge":["res-kb-handbook"]}}'

# 发布（冻结版本）→ 授权
curl -sX POST localhost:8787/admin/api/experts/<id>/publish \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' -d '{"message":"首次发布"}'
curl -sX PUT localhost:8787/admin/api/experts/<id>/visibility \
  -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"allMembers":false,"memberIds":["u-chen"],"teamIds":[]}'

# 端侧：广场 / 我的 / 详情
curl -s localhost:8787/app/api/experts -H 'x-pobuddy-user: u-chen'
curl -s 'localhost:8787/app/api/experts?filter=mine' -H 'x-pobuddy-user: u-chen'

# 使用专家创建会话（无需再选模型）
curl -sX POST localhost:8787/app/api/sessions \
  -H 'x-pobuddy-user: u-chen' -H 'content-type: application/json' -d '{"expertId":"<id>"}'

# 对话生成草稿（只回显，不落库、不自动发布）
curl -sX POST localhost:8787/app/api/experts/draft \
  -H 'x-pobuddy-user: u-chen' -H 'content-type: application/json' \
  -d '{"description":"帮我做一个研判草稿专家，先结论再依据"}'
```

- **生命周期**：`draft → published → offline`；发布生成不可变版本，已发布专家改配置必须先发新版本（`ADMIN_CONFLICT`），删除只允许从未发布的草稿。
- **会话绑定**：`resolveExpertForSession` 在建会话前一次校验状态、可见性、发布快照、模型可见性、工具目录、技能授权与配额；成功后 Document 记录 `expert.id + version`，技能按锁定版本挂载，系统提示以 `pobuddy:expert` section 追加。
- **fail-closed**：未授权 `EXPERT_NOT_AUTHORIZED` 403、下架 `EXPERT_OFFLINE` 409、草稿或绑定资源不可用 `EXPERT_NOT_READY` 409、生成失败 `EXPERT_GENERATE_FAILED` 502；越权使用写 `expert.use` denied 审计。
- **统计与审计**：创建会话累加 `stats.sessions` 与去重使用者，写 `expert.bind`；发布/下架/授权/排序/删除分别写审计。
- **界面**：管理台「执行面 → 专家 / Agent」支持创建/编辑/发布/下架/授权/排序/删除与版本历史；端侧「专家」页支持广场/我的、领域筛选与分页、详情、使用专家创建会话、描述生成草稿。
- **验收**：`tests/e2e/experts.test.ts`（4）、`packages/governance/src/service.test.ts` 专家段（6），纳入 `pnpm verify:m1` 的 `E1–E8` 行。

## 产物链与 Office 文档（O1–O3 已交付 / O4 部分，含 Spec 预览）

工具生成的文件不再塞进 `tool.result` 摘要，而是写入 **Artifact Store**（内容寻址），
结果里只留引用 `artifactRefs`；端侧渲染产物卡，点「预览」看 Spec 降级视图，点「下载」先换短期票据再取字节。
完整契约（Spec v1、编译器、lint、限额、安全清单）见 [`design/office-suite.md`](design/office-suite.md)。

```bash
# 打开 Office 套件（PPTX/DOCX/XLSX 生成 + 跨轮改稿）
POBUDDY_TOOLS=office POBUDDY_APP_UI_ENABLED=1 \
POBUDDY_DATA_DIR=./.data POBUDDY_SECRET_KEY=$(openssl rand -hex 24) pnpm dev

# 登记能力（默认种子已含 7 个 office.*；旧台账需手动登记）
for tool in office.begin office.write office.validate office.render office.inspect office.list office.revise; do
  curl -sX POST localhost:8787/admin/api/capabilities \
    -H "authorization: Bearer $POBUDDY_ADMIN_TOKEN" -H 'content-type: application/json' \
    -d "{\"name\":\"$tool\",\"trustLevel\":\"trusted\"}"
done

# 建会话并声明工具
curl -sX POST localhost:8787/sessions -H 'content-type: application/json' \
  -d '{"owner":"u-chen","model":"prov-deepseek/deepseek-flash","cwd":"/tmp","tools":["office.begin","office.write","office.validate","office.render","office.inspect","office.list","office.revise"]}'
```

- **模型只写 Spec**：`office.begin` 建草稿 → `office.write` 用 JSON Pointer 补丁填 `slides` / `blocks` /
  `sheets` → `office.validate` 自检 → `office.render` 编译成 OOXML 并落产物卡。模型不接触 XML、坐标与文件名。
- **对话页直连**：同时设置 `POBUDDY_TOOLS=office` 与 `POBUDDY_APP_UI_ENABLED=1` 时，端侧建会话会为支持工具调用的模型
  自动声明 7 个 `office.*`，并追加一条精简工作流提示（`begin → write → render`，禁止用 python-docx / python-pptx 代码替代）；
  用户不需要再手工传 `tools`，模型也不会退化成只输出生成代码。
- **预览降级**：产物卡的「预览」调用 `GET /app/api/artifacts/:id/preview`，服务端按 Spec 渲成自包含 HTML
  （无脚本、无外部资源、同会话图片以 data URL 内联），端侧放进 `sandbox=""` iframe。版式与字体以下载文件为准；
  LibreOffice 高保真预览仍按 O4 侧车跟踪。
- **确定性**：固定 zip 条目顺序、固定 `mtime`、不写时间戳；同一 Spec + 同一编译器版本 → 同一 `sha256`。
  重复 `render` 在同一去重键下直接返回首次产物。
- **改稿链**：`office.inspect` 读大纲、`office.list` 找回最近产物、`office.revise` 按补丁重编译；
  新产物 `parentId` 指向旧产物，端侧显示 `v2` 徽标与「本地修改不包含在内」。Spec 存
  `<POBUDDY_DATA_DIR>/office/specs/<sha256>.json`，保留期随产物。
- **格式**：PPTX 8 版式（含 chart/image）、DOCX 6 块、XLSX 多表/冻结表头；xlsx 公式（`=` 开头）直接拒绝，
  image 只接受同会话 `image/png|jpeg|webp` 产物，不解析远程 URL。
- **安全**：能力/工具/审批/审计四道闸门同样生效；高合规会话随 `toolRoute` 拒绝；生成前跑 DLP 预检，
  审计只记元数据（`artifact.create` / `office.render.failed` / `office.revise`），不记正文。
- **O4 现状**：主题白名单、编译并发池（`OFFICE_BUSY` 结构化背压，HTTP 429 + `retry-after`）、治理保留期下发、
  管理台产物页（`/admin/api/artifacts` 展示 Store 实况与最近产物，执行清理同步 `purgeExpired()`）、未注册能力引导与
  Spec 降级预览已落地；LibreOffice 高保真预览、S3/MinIO 后端与 VLM 视觉反馈仍待外部依赖，见
  [`design/TODO.md`](design/TODO.md) T16–T18。
- **验收**：`tests/e2e/office-pptx.test.ts`（3）、`tests/e2e/office-revise.test.ts`（2）、
  `tests/e2e/office-docs.test.ts`（4）、`tests/e2e/office-preview.test.ts`（2）、
  `packages/office-compiler/src/office.test.ts`（9），
  纳入 `pnpm verify:m1` 的 `O2` / `O2a` / `O3a` / `O3b` / `O4` / `O4a` / `O4b` 行。
- **产物下载与预览**：`GET /app/api/artifacts/:id` 元数据、`POST /ticket` 换短期票据、`GET /content?ticket=` 下载；
  `GET /app/api/artifacts/:id/preview` 返回 Office 产物的无脚本 HTML 预览；
  权限只随会话 owner，非 owner 一律 404。`tests/e2e/artifacts.test.ts`（2）与 `tests/e2e/office-preview.test.ts`（2）分别对应 `O1` / `O4b` 行。


## 端侧形态（WebUI 测试形态 + Electron 壳）

`POBUDDY_APP_UI_ENABLED` 是**端侧形态总开关**，不是「网页版开关」：开启后控制面同源挂载 `/app` 静态页与 `/app/api`（[`apps/control-plane/src/server.ts:186-230`](apps/control-plane/src/server.ts)），Electron 壳没有本地页面，只 `loadURL` 同一地址（[`apps/desktop/src/host.js:3`](apps/desktop/src/host.js)）。因此开关关闭时端侧 app 与 WebUI 一起不可用；开启后浏览器也能从同一端口访问 `/app`。当前实现无法只放行 app、拦住浏览器（无客户端类型鉴别与设备准入），该暴露面收口见 [`design/TODO.md`](design/TODO.md) T10。

默认关闭，需显式开启（同时要求管理台开启）；开启后浏览器与 Electron 壳使用同一入口：

```bash
POBUDDY_APP_UI_ENABLED=1 pnpm dev
# 浏览器 / Electron 壳均为 http://127.0.0.1:8787/app
```

身份沿用 M1 开发身份：界面里选择测试账号后，请求携带 `x-pobuddy-user: <memberId>`；服务端按账号做成员隔离与角色判定（viewer 只读、只读降级时拒绝写入），但**不构成认证**。页面常驻「开发身份，非生产可用」「设备准入未启用」提示，只能在本机或受信内网使用。

控制面默认监听 `0.0.0.0`（`pnpm dev*` 与 Compose 都是），Compose 又把 `8787` 发布到宿主机全部网卡，所以开启 `/app` 后同一局域网即可打开 `http://<本机IP>:8787/app`。不需要外部访问时用 `POBUDDY_HOST=127.0.0.1` 收回回环，或把 Compose 端口映射改成 `127.0.0.1:8787:8787`；`/app` 不构成认证，不要暴露到公网。

- **已覆盖**：会话列表（我的/归档、状态筛选、游标分页）、新建会话（按 Provider 分组，只展示已授权且就绪的模型）、会话详情（attach 续传与断线重连、提交/取消、归档/恢复、运行状态与用量徽标、已挂载资源侧栏、assistant 正文 Markdown 预览、turn 失败以 `system.notice` 呈现）、Office 产物卡预览与下载（需 `POBUDDY_TOOLS=office`）、技能页（全部/已挂载筛选、详情、挂载到已有/新会话、卸载、升级提示）、连接器页（全部/已连接筛选、工具清单与本人断开）、只读降级与全局只读横幅、设置页。
- **未启用**：设备准入与证书、OIDC、附件上传、本机执行端、会话内审批、多人协作。界面与设置页显式标注「未启用」，欠账见 [`design/TODO.md`](design/TODO.md) T9。
- **Electron 壳**（窗口基线、单实例、同源导航与外链拦截、渲染进程隔离；加载服务端 `/app`，不内置本地页面，**需服务端同时开启 `POBUDDY_APP_UI_ENABLED`**）：

```bash
POBUDDY_APP_UI_ENABLED=1 pnpm dev                            # 服务端先开启端侧形态
pnpm desktop:dev                                             # 默认加载 http://127.0.0.1:8787/app
POBUDDY_APP_URL=http://<控制面地址>:8787/app pnpm desktop:dev # 远程控制面填可路由地址
```

端侧契约由 `apps/control-plane/src/client-http.ts`（`/app/api`、成员隔离、摘要投影）与 `packages/client-app`（静态资源托管）实现。验收：`tests/e2e/client-app.test.ts`（11 项，随 `pnpm verify:m1` 的 `2.1` 一起执行）、端侧核心模块单元测试（29 项）与 Electron 壳基线（4 项）。

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `PORT` | 控制面端口（单独启动网关时作为网关端口回退） | 8787 |
| `POBUDDY_HOST` | 控制面与网关的监听地址（`dev` / `dev:control` / `dev:gateway` 均生效）；`127.0.0.1` 可收回回环 | `0.0.0.0` |
| `POBUDDY_GATEWAY_PORT` | 网关端口（一键启动与单独启动都优先于 `PORT`） | 8788 |
| `POBUDDY_CONTROL_PLANE_URL` | 网关拉取模型目录的控制面地址 | `http://127.0.0.1:8787` |
| `POBUDDY_GATEWAY_CONFIG_REFRESH` | 目录快照缓存新鲜期（秒） | 10 |
| `POBUDDY_GATEWAY_CONFIG_MAX_STALE` | 控制面不可达时允许使用旧快照的秒数；超期 fail-closed | 300 |
| `GATEWAY_BEARER_TOKEN` | 控制面 ↔ 网关共享令牌（网关鉴权 + 目录拉取） | 无（仅测试可省略） |
| `POBUDDY_GATEWAY_URL` | 控制面指向的网关地址 | `http://127.0.0.1:8788` |
| `POBUDDY_DATA_DIR` | 落盘目录（省略则全内存） | 内存 |
| `POBUDDY_SESSION_STORE` | 会话日志后端：`memory` / `file` / `mysql`；不给 `dataDir` 时为 `memory`，给了为 `file` | 自动 |
| `POBUDDY_MYSQL_URL` | MySQL 连接串（`mysql://user:pass@host:3306/db`）；设置任一分项变量也会启用 MySQL | 无 |
| `POBUDDY_MYSQL_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE` | 分项 MySQL 连接配置 | `127.0.0.1` / `3306` / `root` / 空 / `pobuddy` |
| `POBUDDY_MYSQL_POOL_SIZE` | 控制面 MySQL 连接池上限 | 10 |
| `POBUDDY_MYSQL_CONNECT_RETRIES` / `_CONNECT_RETRY_DELAY_MS` | 启动时连接重试（等待数据库就绪） | 30 / 1000 |
| `POBUDDY_MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL` | 非 TLS 下允许索取 RSA 公钥（MySQL 8 `caching_sha2_password`）；容器内网才建议开 | 关闭 |
| `POBUDDY_GATEWAY_RPS` / `_BURST` | 用户级令牌桶 | 5 / 10 |
| `POBUDDY_ADMIN_ENABLED` | 是否挂载管理台与治理域（`0/false` 关闭） | 开启 |
| `POBUDDY_ADMIN_TOKEN` | 管理台 break-glass owner 令牌；设置后默认关闭开发令牌 | 无 |
| `POBUDDY_ADMIN_DEV_TOKENS` | 开发演示令牌开关（显式值优先于 token 推断） | 未设 token 时开 |
| `POBUDDY_ADMIN_DATA_DIR` | 治理台账目录（未启用 MySQL 时使用 `governance.json` + `audit.ndjson` + `exports/`） | `<dataDir>/admin`，无 dataDir 则内存 |
| `POBUDDY_DSH_VERSION` | 台账中锁定的 DSH 版本（契约测试与升级闸门用） | `0.3.0-rc.4` |
| `POBUDDY_SECRET_KEY` | Provider 密钥的加密主密钥（AES-256-GCM）；缺失时退化为内存存储 | 无 |
| `POBUDDY_APP_UI_ENABLED` | 端侧形态总开关：同时挂载 `/app` 静态页与 `/app/api`；Electron 壳加载同一地址（`1/true/yes` 开启；管理台关闭时忽略） | 关闭 |
| `POBUDDY_APP_ENV_LABEL` | 端侧界面展示的环境标签 | `测试环境` |
| `POBUDDY_APP_WORKSPACE` | 端侧新建会话的测试工作区（作为会话 cwd，投影时脱敏为 `<workspace>`） | `<系统临时目录>/pobuddy-client` |
| `POBUDDY_APP_VERSION` | 端侧界面展示的版本号 | 控制面版本 |
| `POBUDDY_APP_URL` | Electron 壳加载的入口地址（仅 http/https） | `http://127.0.0.1:8787/app` |
| `POBUDDY_TOOLS` | 启用的内置工具（逗号分隔：`echo` / `artifact-demo` / `office` 或 `office.begin` 等；仍需在能力注册表登记为 trusted） | 无 |
| `POBUDDY_MCP_ALLOWED_COMMANDS` | 连接器 stdio 启动命令白名单（逗号分隔，按 basename 匹配；空值等同不允许） | `node` |
| `POBUDDY_SKILL_ALLOW_SCRIPTS` | 允许登记含脚本扩展名的技能包（无容器沙箱，默认拒绝；技能脚本永不执行） | 关闭 |

## 架构

目标态与不变式（单提交线、单写者纪元、崩溃续跑、凭证隔离）见设计 §2、§3.1。本仓库只补充与目标态的差异：

- ExecHost 已实现 `InProcessExecHost` 与 `WsRemoteExecHost`（帧协议 invoke/result/cancel，callId 幂等），并已接入内核工具链（可信能力按能力注册表路由，见「工具执行」）。Router/Scheduler、容器池与 Managed Worker 属设计 §3.3–§3.4，尚未落地（见 T6）。
- 控制面进程内装配 Attach Gateway + Session Store + Kernel Host + 治理域；模型出口独立为 `apps/model-gateway`，provider 密钥只在该进程内解析。
- 内核每活跃会话一个 `dsh-agent` 实例，空闲 LRU 逐出，激活时从 Session Store 重建。

## 目录与设计章节对照

| 目录 | 职责 | 设计章节 |
|---|---|---|
| `packages/protocol` | 领域契约单一出口：Entry/Document/Task/Commit/Attach/ExecHost/网关帧/错误码 | §3.1、§3.7、§3.4 |
| `packages/session-store` | 单提交线、写权纪元、原子提交、事件广播；内存 + 文件日志 + **MySQL** 三后端 + **可复用契约测试** | §3.1 |
| `packages/durable-task` | 任务状态机、检查点、启动扫描续跑、重试策略 | §3.1 第 4 条、§3.5 |
| `packages/exec-host` | ExecHost 抽象 + 进程内实现 + WS 远程实现 + Worker 帧协议 | §3.3、§3.4 |
| `packages/artifact-store` | 产物旁路存储：内容寻址、append-only 索引、保留期/配额/清理；内存与文件后端 | §3.6、[`office-suite.md`](design/office-suite.md) §9 |
| `packages/office-compiler` | 纯 TS OOXML 编译器：确定性 zip、Spec 校验/lint、PPTX 8 版式、DOCX 6 块、XLSX 多表、Spec→HTML 降级预览；无第三方运行时 | [`office-suite.md`](design/office-suite.md) §6 / §10.1 |
| `packages/dsh-kernel` | **唯一** import `@deepseek-ai/dsh-*` 之处：内核组合、网关适配器、agent 作用域、LRU 逐出 | §3.2、§6 |
| `apps/model-gateway` | 唯一出模型口：凭证存储、NDJSON 流、限流、取消传播 | §3.2、§3.4 |
| `apps/control-plane` | HTTP API、Attach WS（续传/只读/inbox）、运行时装配、冷启动恢复 | §3.7、§4 |
| `packages/governance` | 治理域与管理台：RBAC、策略版本化、DLP/egress、配额、审批、审计台账（文件 / MySQL 版本化快照 + 审计表）、只读投影、静态 UI 与 `/admin/api` | §3.5、§3.6、§5 阶段 3 |
| `packages/mysql` | MySQL 连接池封装、环境变量配置解析与迁移执行器（会话日志与治理台账共用） | §3.1 |
| `packages/client-app` | 端侧工作台静态资源与托管：无构建步骤、字面量白名单、CSP、`no-store`；客户端核心模块（attach/投影/模型/错误文案）可被 vitest 直测 | 端侧 §2、§7 |
| `apps/desktop` | Electron 壳：窗口安全基线、单实例、同源导航与外链拦截、preload 运行形态标记 | 端侧 §0.7 |
| `tests/e2e` | 阶段 0/1 与端侧工作台验收 | §5、§7；端侧 §0.6 |
| `scripts/check-dsh-surface.ts` | 底座依赖面闸门 | §6 风险表 |
| `scripts/verify-m1.ts` | 验收矩阵执行器 | §7 |

内核装配顺序（由 DSH 服务依赖决定，全部收敛在 `packages/dsh-kernel/src/composition.ts`）：

```
timer → llm → sessionPersistence → sessionData → sessions → sessionProjections
      → systemPrompt → tools → nativeToolRegistry → agents → agentLoop
```

## M1 验收矩阵

验收标准见设计 §5 阶段 0/1 表格中的同名任务，本表只记录测试映射与状态（1.1a 为 1.1 的提交原子性子检查；2.1 为端侧 P1 工作台在 WebUI 测试形态下的覆盖，设计 §0.6 的 Electron 形态验收仍欠，见 T9）：

| 编号 | 测试 | 状态 |
|---|---|---|
| 0.1 | `tests/e2e/turn-roundtrip.test.ts` | ✅ |
| 0.2 | `tests/e2e/remote-exec-kill.test.ts` | ✅ |
| 0.3 | `tests/e2e/crash-resume.test.ts` | ✅ |
| 1.1 | `packages/session-store/src/store.test.ts`（内存 + 文件日志双后端，24 项） | ✅ |
| 1.1a | `packages/session-store/src/backends/file-journal.test.ts`（尾部撕裂整批丢弃） | ✅ |
| 1.2 | `packages/durable-task/src/scheduler.test.ts` | ✅ |
| 1.3 | `packages/dsh-kernel/src/host.test.ts` | ✅ |
| 1.4 | `tests/e2e/cancel-propagation.test.ts`、`tests/e2e/credential-isolation.test.ts` | ✅ |
| 1.5 | `tests/e2e/attach-resume.test.ts` | ✅ |
| 1.6 | `tests/e2e/fork-reset.test.ts` | ✅ |
| 2.1 | `tests/e2e/client-app.test.ts`（静态托管与 CSP、成员隔离、attach 身份/续传/resync、只读、归档恢复、模型目录、失败可见） | ✅ |

## 已知欠账

全部已知欠账分两处维护，不重复登记：已交付能力的欠账（T1–T18，含现状、影响、收敛动作与**可执行的完成判据**；其中 T16–T18 为 2026-12-29 自 [`design/TODO-office.md`](design/TODO-office.md) 迁入的 Office 外部依赖项）见 [`design/TODO.md`](design/TODO.md)；连接器 / 专家 / 插件与工具执行链路的未交付工作项（G/M/E/S/X）见 [`design/TODO-agent-capabilities.md`](design/TODO-agent-capabilities.md)。

## 底座版本策略

- 全部 DSH 依赖锁定在 `0.3.0-rc.4`（`cordis` 4.2.1、`cordis-plugin-timer` 1.3.1），声明集中在 `packages/dsh-kernel/package.json`。
- 升级流程：改版本 → `pnpm install` → `pnpm check:dsh`（符号面闸门）→ `pnpm test`（186 项通过 / 3 项跳过；含 MySQL 时 189 项通过）。任一失败即回滚。
- 只有 `packages/dsh-kernel` 与（适配器所在的）同一包可以 import `@deepseek-ai/*`；其余包禁止直接依赖底座，保证内核可替换、可回放。
