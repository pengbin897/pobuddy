# TODO —— 产物与 Office 文档套件（Artifact / Office）

> 建立于 2026-12-27，自 [`TODO-agent-capabilities.md`](TODO-agent-capabilities.md) §7a 迁出，并补入 O3 拆分与契约缺口。
>
> 与其它文件的分工：
> - [`TODO.md`](TODO.md)：M1 已交付能力的欠账（T1–T10），口径是「已上线但未收敛」；
> - [`TODO-agent-capabilities.md`](TODO-agent-capabilities.md)：连接器 / 专家 / 插件（G/M/E/S/X）；
> - **本文件**：产物链与 Office 文档生成（O 组），含 Spec 存储与跨轮改稿链。
>
> 实现契约见 [`office-suite.md`](office-suite.md)：字段、错误码、限额、审计与验收以该文为准，本文件只登记工作项、状态与契约缺口，不重复维护细节。
>
> 状态图例：`todo` 未开工 · `doing` 进行中 · `done` 已收敛 · `blocked` 被外部依赖阻塞 · `dropped` 取消
> 估算单位：人周（pw），含联调不含评审。

## 1. 现状基线（2026-12-27，对照代码）

| 能力 | 用户可见形态 | 完成度 | 说明 |
|---|---|---|---|
| 产物下载 | 会话内产物卡 → 换取票据 → 下载 | 交付 | Artifact Store + HMAC 票据 + 会话 owner 校验 + `artifact.download` 审计 |
| Office 预览 | 产物卡「预览」→ 无脚本 HTML | 交付（降级） | 按 Spec 渲染；同会话图片内联；LibreOffice 高保真预览仍 blocked |
| 工具产物引用 | `tool.result.artifactRefs` | 交付 | 内核暂存 → 投影 → 端侧产物卡 |
| Office 生成 | `office.begin/write/validate/render` → 产物卡 | 交付 | PPTX 8 版式、DOCX 6 块、XLSX 多表；确定性 digest、lint 自修复、公式拒绝 |
| 跨轮改稿 | `office.inspect/list` + `office.revise` → v2 徽标 | 交付 | Spec 旁路存储、`parentId`/`version` 链、旧产物保留、跨会话 404 |

**已就绪、不需要重复实现：**

- `packages/artifact-store`：内容寻址 `objects/<sha256>`、append-only `index.ndjson`（fsync、尾部半行丢弃）、`put` 幂等（同 `sessionId + callId` 返回首次记录）、保留期与配额、读取完整性校验；`ArtifactRecord.parentId` 已由 Office 改稿链写入。
- `packages/office-compiler`：纯 TS OOXML 编译器（无第三方运行时）；确定性 zip（固定条目顺序与 `mtime`）、Spec 校验/lint、PPTX 8 版式 + `gov-blue` 主题、DOCX 6 块、XLSX 多表/列类型/冻结表头、chart 内嵌缓存、image 同会话引用。
- 协议：`OFFICE_SPEC_INVALID` / `OFFICE_LIMIT_EXCEEDED` / `OFFICE_UNSUPPORTED_FORMAT` / `OFFICE_BUSY` / `OFFICE_TIMEOUT` / `OFFICE_COMPILE_FAILED` / `OFFICE_DISABLED` 七个错误码已声明（`packages/protocol/src/errors.ts:80`），HTTP 映射已就绪（422 / 429 / 502 / 504 / 503，`apps/control-plane/src/http.ts:220`）。
- 端侧产物卡：格式徽标 + 大小 + 下载按钮 + `features.artifacts` 开关（`packages/client-app/src/assets/js/ui/artifact.js`）；改稿产物显示 `v{version}` 徽标与「本地修改不包含在内」。
- 控制面：`apps/control-plane/src/office/` 提供 Spec 存储、草稿区、七个工具、编译并发池、DLP 预检与审计端口；`POBUDDY_TOOLS=office` 注册整套工具。
- 管理台：能力页展示部署工具与漏登记能力（含 `unknown tools` / `CAPABILITY_NOT_REGISTERED` 修复路径）；「审批与产物」页读取 Store `stats()` 实况，执行清理同步 `purgeExpired()` 并留痕。

**基线校验（2026-12-27，对照代码）：**

- `POBUDDY_TOOLS` 接受 `echo` / `artifact-demo` / `office` / `office.*`（`apps/control-plane/src/index.ts:61`）；
- `office.begin/write/validate/render/inspect/list/revise` 已注册为 `trusted`，默认种子含 7 项能力（`packages/governance/src/seed.ts`）；
- 验收：`tests/e2e/office-pptx.test.ts`、`office-revise.test.ts`、`office-docs.test.ts` 与 `packages/office-compiler/src/office.test.ts`。

## 2. 工作项汇总

| ID | 范围 | 依赖 | 估算 | 状态 |
|---|---|---|---|---|
| O1 | 产物旁路存储与下载链（Artifact Store、票据、产物卡、下载审计） | G1–G4 | 1.5 pw | done |
| O2 | PPTX 编译器（8 版式 + 主题）、lint 引擎、`office.begin/write/validate/render` | O1 | 3–4 pw | done |
| O3a | Spec 持久化、`office.inspect` / `office.list`、`office.revise` 改稿链、版本徽标 | O2、O5 | 2–2.5 pw | done |
| O3b | DOCX/XLSX、chart/image 版式、DLP 预检 | O2 | 2–2.5 pw | done |
| O4 | 模板/主题白名单、预览降级、视觉反馈、S3/MinIO、并发池、保留期统一、管理台产物页 | O3a/O3b | 3–5 pw | blocked（5/7 done） |
| O4b | 对话页直连与 Spec 降级预览：自动声明 `office.*`、`/preview`、产物卡预览 | O2/O4 | 1 pw | done |
| O5 | 契约补章：Spec 存储、inspect/list 工具面、revise 语义、保留期口径 | — | 0.5 pw | done |
| **合计** | | | **13–17 pw** | **7/8 done，O4 blocked（5/7）** |

> **O4 交付范围（2026-12-27）**：主题白名单、编译并发池（`OFFICE_BUSY` 背压）、治理保留期下发（`artifactPolicy.retentionDays` → Store 默认 + 生成时 `ttlMs`）、管理台产物页（`/admin/api/artifacts` 直读 Store `stats()`，执行清理同步 `purgeExpired()`）与未注册能力引导已落地；LibreOffice 高保真预览、S3/MinIO 后端、`supportsVision` 视觉反馈因缺外部依赖为 blocked，见 §8。
>
> **O4b 交付范围（2026-12-28）**：端侧建会话自动声明 `office.*`（仅在 Office 启用、工具执行开关开启且模型 `supportsTools` 时）；
> `GET /app/api/artifacts/:id/preview` 按 Spec 渲成无脚本 HTML（CSP + `sandbox=""`），产物卡增加「预览」。
> 这是降级预览，不改变 §9「修改是在 Spec 上重编译」的产品语义。

> **与原登记口径的差异**：原 O3「DOCX + XLSX + chart/image + `office.revise`」3–4 pw 拆为 O3a / O3b（共 4–5 pw），总估算上调约 1 pw。原因是改稿链不是「加一个工具」，它需要先补三件契约里没有的东西：Spec 持久化（契约只有一句「服务端保存 7 天」）、模型可用的结构摘要（否则写不出正确的 JSON Pointer）、上下文被裁剪后的产物兜底列表。
>
> O5 是文档项，但与 O3a 强绑定：契约冻结于 2026-12-27 且声明「修改必须同步改本文件与对应测试」，新增工具必须先写进契约 §5 再实现。

## 3. O1 产物旁路存储与下载链 —— done

**用户可见形态**：工具产出文件后，会话内出现产物卡；点击下载换取 300s（默认）短期票据，直接落到本地；非会话 owner 一律 404。

**交付内容**

| 层 | 位置 | 内容 |
|---|---|---|
| 存储 | `packages/artifact-store/src/{file,memory}.ts` | 内容寻址、`index.ndjson` 回放（尾部半行丢弃）、`sessionId + callId` 幂等、保留期与配额、读取时完整性校验；两后端共用 10 项契约测试 |
| 内核 | `packages/dsh-kernel/src/tools.ts` | 工具结果 `artifacts` 写入 `KernelToolResult.artifactRefs`，`tool/result` 投影输出，暂存即回收 |
| 控制面 | `apps/control-plane/src/client-http.ts` | `/app/api/artifacts/:id`（元数据）、`POST /ticket`（HMAC-SHA256，TTL 取 `artifactPolicy.presignedTtlSeconds` 夹取 30–3600s）、`GET /content?ticket=`；owner 按会话 Document 判定；MIME 白名单 + `no-store`/`nosniff`/attachment；`artifact.download` 审计 |
| 端侧 | `packages/client-app/src/assets/js/ui/artifact.js` | 产物卡（格式徽标、大小、下载）、失败提示 |
| 用例 | `tests/e2e/artifacts.test.ts` | 2 项：产物引用与票据下载、跨成员 404 |

**验收**：`tests/e2e/artifacts.test.ts` 全绿；`pnpm verify:m1` 21 项（含 O1 行）；O1 交付时 `pnpm test` 241 passed / 3 skipped。

**已知边界（不是 O1 欠账，由后续项消化）**

1. `parentId` 只存不读：`GET /app/api/artifacts/:id` 已投影（`apps/control-plane/src/client-http.ts:718`），端侧产物卡未展示 → 归 O3a。
2. 保留期两处各自生效：治理 `artifactPolicy.retentionDays` 与 Store `retentionMs` 未打通（契约 §15 风险 3）→ 归 O4。
3. 无附件上传，用户本地改过的文件无法回传 → 归 T9，影响「改稿」的产品语义（见 §9）。

## 4. O5 契约补章（前置）—— done

**落地结果（2026-12-27）**：`office-suite.md` §5 已新增 `office.inspect` / `office.list` 与 `office.revise` 语义，
§9.1 已写入 Spec 旁路存储与保留期口径，§12 增加 `office.revise` 审计，§15 风险 3 归属改为 O4。
O3a 实现与契约逐条对应，无需再改契约。

**为什么必须先做**：`office-suite.md` 是冻结契约，改稿链的三个必要件在其中缺失或只有一句口头承诺。不先补章，O3a 就是「实现先于契约」，且验收矩阵无法对应。

**需要写进契约的四处**

1. **§5 工具表新增两个工具**
   - `office.inspect({ artifactId })` → `{ kind, revision, theme, outline: [{ path, layout|type, title, count }] }`；只返回大纲，不返回正文段落，输出 ≤ 8 KiB。
   - `office.list({ limit? })` → 本会话最近 N 个产物 `{ artifactId, name, kind, version, parentId, createdAt, expiresAt }`，默认 10、上限 50。
   - 两者 `trust` 均为 `trusted`，`timeoutMs` 5s。
2. **§9 新增「Spec 旁路存储」小节**：`specs/<sha256>.json` 内容寻址；`office.render` 写 `meta.specRef = { digest, bytes }`；保留期**随产物 `expiresAt`**（取代 §5 现存的「7 天或随产物保留期」二选一）；`purgeExpired()` 连带回收；Spec 正文不进治理台账、不进会话日志、不进审计。
3. **§5 `office.revise` 语义补全**：`kind` 不可变；`artifactId` 必须属于当前会话（跨会话按 404，不区分不存在与无权）；`ops` 的 `path` 不存在时报 `OFFICE_SPEC_INVALID` 并带 `path`；同一 `artifactId` 允许并发分叉。
4. **§15 风险 3** 由「M-C 统一」改为「O4 统一」，与本文口径对齐。

**判据**：契约 §5/§9/§14 与本文工作项一一对应；O3a 开工时无需再改契约。

## 5. O2 PPTX 生成（3–4 pw）—— done

**交付记录**：`packages/office-compiler`（确定性 zip、Spec 校验/lint、PPTX 8 版式、DOCX/XLSX）、
`apps/control-plane/src/office/`（草稿区、七个工具、并发池、DLP/审计端口）；
验收 `tests/e2e/office-pptx.test.ts`（3）与 `packages/office-compiler/src/office.test.ts`（8）。

**用户可见功能**

对话里说「把刚才的分析做成 10 页汇报 PPT」，模型只写结构化 JSON Spec，编译成 `.pptx` 落在会话产物卡上，下载即可打开。

- 6 种版式：`cover` 封面、`section` 过渡页、`bullets` 要点页、`two-column` 左右对比、`table` 表格页、`summary` 总结页；1 套主题（`gov-blue`）。模型只填槽位（标题、要点、列、行），不接触坐标、XML、文件名规则。
- 模型自检与自修复：`office.validate` 只跑 schema + lint 不编译，返回 `{ path, code, severity, message }`；有 error 级问题时 `render` 不产文件，让模型自己改（`TEXT_OVERFLOW` 等 warning 不阻断，但必须带警告，禁止静默截断）。
- 确定性：同一 Spec + 同一编译器版本 → 同一 `sha256`；`docId + revision + compilerVersion` 未变时重复 `render` 直接返回上次产物（第二层幂等）。
- 草稿区：会话内内存，每会话 ≤ 20 个、闲置 1h 回收；Spec ≤ 512 KiB、≤ 30 页。

**交付内容**

- `packages/office-compiler`：纯 TS、无系统依赖。zip 写入器用 `node:zlib`；条目顺序固定、`mtime` 固定 `1980-01-01T00:00:00Z`、不写 OS 属性、不写 `docProps/app.xml` 时间戳 → digest 可复现。
- pptx 6 版式槽位表（EMU 坐标）+ CJK/Latin 字宽度量表（驱动 `TEXT_OVERFLOW`）；只写字体名，不嵌入字体。
- lint 引擎覆盖契约 §7 全表（chart 相关除外）。
- 四个工具 + 能力注册（`trusted`）+ 管理台工具页可见；未注册能力的引导文案已补（能力页展示部署工具、漏登记工具与修复路径，契约 §15 风险 5）。

**判据**

- 同 Spec 两次 `render` 的 `digest` 相同；`unzip -t` 校验包结构通过；LibreOffice/WPS/Office 至少一端人工打开一次。
- 非法 / 超限 Spec → 结构化 `issues` 且**不产文件**，落 `office.render.failed` 审计。
- 未声明工具、未注册能力、高合规会话 → 按 G2/G4 拒绝，不静默降级。

## 6. O3a 跨轮改稿链（2–2.5 pw）—— done

**交付记录**：`apps/control-plane/src/office/spec-store.ts`（`specs/<sha256>.json`）、
`service.ts` 的 `inspect/list/revise`、产物 `meta.specRef/version/revision`、端侧 `v{version}` 徽标；
验收 `tests/e2e/office-revise.test.ts`（2，含未修改页字节一致与跨会话 404）。

**用户可见功能**

第 2 轮说「把第三段的数据换成环比下降 3.2%，再加一张月度统计表」，模型不重写整份文档，而是基于上一轮产物生成新一版：

- 产物卡 B 标注「第 2 版 · 基于第 1 版」，旧产物 A 仍可下载；
- 用户没有提到的页/段落逐字节不变（同 Spec 同编译器的确定性保证）；
- 省 token、保持样式与页码连续。

**为什么锚点必须是 `artifactId`**：草稿区 `docId` 是内存 + 闲置 1h 回收，跨轮（尤其隔天）必然失效；只有落库的产物 id 长期可靠。

**交付内容**

1. **Spec 旁路存储**（按 O5 契约）：`render` 成功时把规范化 Spec 按内容寻址写入 `specs/<sha256>.json`，产物 `meta.specRef` 只存引用与 digest。
2. **`office.inspect`**：返回大纲级摘要。没有它模型看不到原 Spec，写不出 `/slides/2/title` 这类路径——这是原契约里缺的一环。
3. **`office.list`**：上下文被裁剪后，按会话列出最近产物，兜底「模型不知道旧 artifactId」。
4. **`office.revise({ artifactId, ops, fileName? })`**：读 Spec → 校验 `kind` 与 `sessionId` → 应用 JSON Pointer 补丁（`set`/`append`/`remove`）→ 走与 `render` 相同的 lint 与限额 → 编译 → `put({ parentId: artifactId })` → 返回结构同 `render` 并附 `version`。
5. **端侧产物卡**：`v2` 徽标 + 「基于第 N 版重新生成，本地修改不包含在内」。`parentId` 已由 `/app/api/artifacts/:id` 投影，不需要新接口。
6. **审计**：`artifact.create` 独立事件（`{ artifactId, kind, pages, bytes, digest, compilerVersion, ms }`）+ `office.revise`（`{ artifactId, parentId, ops, specDigest, ms }`，不记正文）。

**并发、幂等与过期**

- 幂等：同 `callId` 重放由 O1 的 `sessionId + callId` 保证，返回首次产物。
- 并发：同一 `artifactId` 被两个 turn 同时改，允许分叉（两个产物同 `parentId`），不引入服务端锁；产物卡按 `parentId` 展示链，而非线性「第 N 版」。
- 过期：命中已过期产物 → `ARTIFACT_EXPIRED`，提示「请重新生成」，不回退到新建。

**判据**

- 第 2 轮改稿：新产物 `parentId` 正确、旧产物仍可下载、未修改段落不被改动。
- 跨会话 `revise` → 404（不区分不存在与无权）。
- `office.inspect` 输出不含正文，体积 ≤ 8 KiB；`office.list` 不含他人会话产物。
- 模拟上下文裁剪（只保留最后几条消息）后，`office.list → inspect → revise` 全链路仍可完成。
- `path` 不存在、跨 `kind` 改稿 → `OFFICE_SPEC_INVALID` 带 `path`，不产文件。

## 7. O3b DOCX/XLSX 与图表（2–2.5 pw）—— done

**交付记录**：DOCX 6 块/numbering/styles、XLSX 多表/列类型/冻结表头/公式拒绝、
PPTX chart（bar/line/pie）与同会话 image、DLP 预检；验收 `tests/e2e/office-docs.test.ts`（4）。

**用户可见功能**

- **DOCX**：6 种线性块 `heading(1..3) / paragraph / bullets(numbers) / table / pagebreak / quote`，≤ 80 块；标题必须从 1 开始且不跳级（`HEADING_ORDER`）。
- **XLSX**：多工作表（≤ 10 表、单表 ≤ 5000 行、总单元格 ≤ 5 万）、列类型与数值格式、冻结表头、表名合法性（`SHEET_NAME_INVALID`）。
- **公式明确拒绝**：以 `=` 开头的单元格报 `FORMULA_NOT_ALLOWED`，要求模型给数值。这是安全设计（杜绝 `WEBSERVICE`/`HYPERLINK`/`DDE` 类注入），不是能力缺失。
- **chart 版式**：内嵌 `c:chart` + 缓存数值，无外部工作簿链接；系列 ≤ 4、分类 ≤ 12、`values.length === categories.length`。
- **image 版式**：只接受**同一会话**已产出的 `image/png|jpeg|webp`（`blobId`），不解析远程 URL、不下载外网资源。
- **DLP 预检**：生成前对 Spec 文本跑规则，命中高敏规则直接拒绝并审计。

**判据**：docx/xlsx 均可生成并下载；xlsx 公式被拒绝且不产文件；`heading` 跳级报错；image 引用他会话产物被拒。

## 8. O4 模板、预览与规模化（3–5 pw）—— blocked（5/7 done）

| 子项 | 内容 | 判据 | 状态 |
|---|---|---|---|
| 模板/主题白名单 | 来自治理策略，禁止模型自定义主题 | 未在白名单的 theme 报错 | done（`themeWhitelist`，缺省仅 `gov-blue`） |
| 并发池 | 编译 worker 池或进程隔离，`OFFICE_BUSY` 背压 | 超限返回 429 + `retry-after` | done（进程内 2 并发 / 16 排队；HTTP 429 带 `retry-after`） |
| 保留期统一 | 治理 `artifactPolicy.retentionDays` 下发到 Store | 台账显示过期后内容同步回收 | done（启动 `setDefaultRetention` + 生成时 `ttlMs`） |
| Spec 降级预览 | 产物卡「预览」按 Spec 渲成无脚本 HTML，失败不影响下载 | 预览含标题/版式；跨成员 404；CSP + sandbox | done（O4b，`tests/e2e/office-preview.test.ts`） |
| 预览降级（高保真） | LibreOffice 侧车生成 PDF/缩略图，失败不影响下载 | 预览失败时产物卡仍可下载 | blocked（需外部侧车；Spec 预览已可先用） |
| 视觉反馈 | 模型目录增加 `supportsVision`（当前 `ModelRecord` 无此字段），用 VLM 判断真实溢出 | 无字段时跳过，不阻塞 | blocked（依赖预览侧车渲染出图 + 目录字段） |
| Artifact Store 后端 | S3/MinIO 扩展 | 多实例共享与对象存储回收 | blocked（需外部依赖） |
| 管理台产物页 | 产物清单、存储占用、过期清理 | 与 Store `stats()` 一致 | done（`/admin/api/artifacts` 返回 `store` + 最近 20 条 `storeArtifacts`；执行清理同步 `purgeExpired`，失败原因可见） |

**判据**：预览失败不影响下载；`OFFICE_BUSY` 有 `retry-after`；保留期只有一个事实来源；管理台产物占用与 Store `stats()` 一致，清理同时回收台账与对象；Spec 预览跨成员一律 404，响应不含脚本与外部资源。

## 9. 产品语义边界（必须写进产品说明，避免误期）

| 项 | 结论 | 依据 |
|---|---|---|
| 「修改」的语义 | 按 Spec **重新编译一版**，不是在 OOXML 上打补丁 | 契约 §1 非目标：不做「读入 → 编辑 → 回写」既有文档 |
| 用户本地手改 | 下载后在 Word/WPS 里的修改**不回流**改稿链 | v1 无附件上传（T9 open，`TODO.md:174`） |
| 格式 | `kind` 不可变，docx 不能改成 pptx | 改稿是「同格式新版本」 |
| 高合规会话 | Office 生成不可用，随 `toolRoute` 拒绝，不静默降级 | 契约 §1 / §11 |
| 预览 | v1 是 **Spec 降级预览**（HTML），不等于 OOXML 渲染；字体/分页/图表以下载文件为准 | 契约 §10.1 / §15 风险 7 |
| 公式 | xlsx 以 `=` 开头直接拒绝 | 契约 §4.4 / §11 公式注入 |

> 若产品确实需要「用户上传改过的 docx 继续改」，路径是 T9 附件 + 一个 OOXML 读入分支，属新能力，不在本文件范围内，需另行立项。

## 10. 建议实施顺序（2026-12-27 已执行）

1. **O5**（done）：先把 Spec 存储与两个新工具写进契约。
2. **O2**（done）：打通「Spec → 编译器 → 产物卡 → 下载」，验证确定性。
3. **O3a**（done）：改稿链，用户感知最强，且是「继续修改」场景的唯一实现路径。
4. **O3b**（done）：DOCX/XLSX 与图表，补齐公文与报表场景。
5. **O4**（blocked，5/7 done）：主题白名单、并发池、保留期与管理台产物页已收敛；LibreOffice 高保真预览/S3/视觉反馈待外部依赖。
6. **O4b**（done）：端侧自动声明 `office.*` + Spec 降级预览，打通「对话页生成 → 预览 → 下载」。

## 11. 维护规则

1. 每项状态变化必须同批更新本文件；`done` 必须附可执行判据与用例位置。
2. 新增工作项沿用 `O<序号>`（如 `O3c`、`O6`），不重排既有编号。
3. 契约变更（`office-suite.md`）与本文状态变更必须同批提交，避免两处口径分叉。
4. 完成项保留 30 天后归档到文末「已收敛」小节，不直接删除。

## 12. 变更记录

### 2026-12-28 · O4b 对话页直连与 Spec 降级预览

- 端侧建会话（`/app/api/sessions`）在 Office 启用、工具执行开关开启且模型 `supportsTools` 时自动声明 7 个 `office.*`；
  追加一条精简工作流提示（`begin → write → render`，禁止用 python-docx / python-pptx 代码替代）；
  专家会话仍以专家版本的工具集与系统提示为准，不隐式追加。
- 新增 `GET /app/api/artifacts/:id/preview`：只读 `meta.specRef` 的 Spec，`previewHtml()` 渲成自包含 HTML；
  同会话图片以 data URL 内联（总预算 16 MiB）；owner 校验、`no-store`、`nosniff` 与 `default-src 'none'` CSP。
- 端侧产物卡新增「预览」按钮，HTML 放入 `sandbox=""` iframe；`/app/api/meta` 暴露 `features.office` / `features.officePreview`。
- 契约：`office-suite.md` §1 非目标、§10.1、§11、§13 M-C、§14、§15 同步。
- 验收：`tests/e2e/office-preview.test.ts`（2）、`packages/office-compiler/src/office.test.ts`（9，+1 预览）；
  `pnpm verify:m1` 新增 `O4b` 行。

### 2026-12-27 · O4 管理台产物页与未注册能力引导

- 管理台产物页对齐 Store：治理服务新增 `artifactStore` 端口，`GET /admin/api/artifacts` 返回 `store` 实况（`stats()`）与 `storeArtifacts`（最近 20 条元数据；读取失败降级为 `storeError`，不阻断台账）；`POST /admin/api/artifacts/cleanup` 非演练时同步 `purgeExpired()`，`CleanupTask` 与 `cleanup.run` 审计记录 `storeRemoved` / `storeFreedBytes`。
- 管理台 UI：「审批与产物」页新增 Store 实况卡与清理回收列，产物占用改用 Store 字节；原「Artifact Store」表改标「台账」，避免把显式登记项当成全部产物。
- 风险 5 引导：`listCapabilities()` 返回部署工具目录与 `unregisteredTools`，能力页展示对齐横幅，区分 `unknown tools`（缺部署登记）与 `CAPABILITY_NOT_REGISTERED`（缺治理登记）并给出修复步骤。
- 契约：`office-suite.md` §9、§12、§13 M-C、§14、§15 同步口径。
- 验收：`packages/artifact-store/src/store.test.ts`（11，+1 全局清单）、`packages/governance/src/service.test.ts`（41，+3）、`tests/e2e/artifacts.test.ts`（2，新增 Store 实况/清理断言）；`pnpm verify:m1` 28 项全通过；全量 `pnpm test` 278 passed / 3 skipped。

### 2026-12-27 · O2/O3a/O3b/O5 交付，O4 部分收敛

- O5 补齐契约：`office.inspect` / `office.list`、Spec 旁路存储 §9.1、`revise` 跨会话/kind 语义、审计事件。
- 新增 `packages/office-compiler`：确定性 zip、Spec 校验/lint、PPTX 8 版式、DOCX 6 块、XLSX 多表、chart/image。
- 新增 `apps/control-plane/src/office/`：草稿区、Spec 存储、七个工具、编译并发池、DLP 预检、审计端口；`POBUDDY_TOOLS=office` 可启用。
- 改稿链落地：产物 `meta.specRef/version/revision`、`parentId` 链、端侧版本徽标；未修改页字节不变。
- O4 收敛主题白名单、并发池与保留期下发；预览/S3/视觉反馈仍待外部依赖，管理台产物页见下一条。
- 验收：`office-pptx`（3）、`office-revise`（2）、`office-docs`（4）、编译器单测（8），全量 `pnpm test` 272 passed / 3 skipped。

### 2026-12-27 · 自 `TODO-agent-capabilities.md` 迁出并拆分

- O1–O4 从 `TODO-agent-capabilities.md` §7a 移出，原文件汇总表同步去掉 O 行（35 → 31 项、30/35 → 29/31 done）。
- O3 拆为 O3a（Spec 持久化 + `inspect`/`list` + `revise` 改稿链 + 版本徽标）与 O3b（DOCX/XLSX、chart/image、DLP），总估算由 3–4 pw 调整为 4–5 pw。
- 新增 O5 契约补章：原契约只有「读回原 Spec（服务端保存 7 天）」一句，缺 Spec 存储位置、保留期口径、`inspect`/`list` 工具面与 `revise` 的跨会话/并发语义。
- 新增 §9「产品语义边界」：明确改稿是 Spec 级重编译，用户本地手改不回流（依赖 T9 附件才有「上传改稿」路径）。
- O4 追加两项：保留期双写统一（原契约 §15 风险 3 挂在 M-C）、管理台产物页。
