# 端侧对话生成 Office 文档套件（契约 v1）

> 状态：契约冻结于 2026-12-27；O1（产物链）已交付，O5 补充 Spec 存储、`inspect`/`list` 与改稿语义后，
> O2（PPTX）、O3a（改稿链）、O3b（DOCX/XLSX + chart/image + DLP）已交付；O4 已收敛主题白名单、
> 并发池、保留期、管理台产物页与 Spec 降级预览，LibreOffice 高保真预览/S3/视觉反馈仍待外部依赖。
> 关联：[`端侧APP详细设计.md`](端侧APP详细设计.md) 第 4 章（产物）、[`TODO.md`](TODO.md) T6/T9、
> [`enterprise-agent-platform-on-dsh.md`](enterprise-agent-platform-on-dsh.md) §5（Capability / Artifact）、
> [`TODO-office.md`](TODO-office.md)（O 组工作项、O5 契约补章清单）。
>
> 本文是**实现契约**，不是愿景文档：字段、错误码、限额、审计事件与验收判据都以本文为准；
> 修改必须同步改本文件与对应测试。

## 1. 目标与非目标

**目标**：用户在端侧对话里说「把刚才的分析做成 10 页汇报 PPT」，模型通过受治理的工具写出一份
可直接打开、可下载的 `.pptx` / `.docx` / `.xlsx`，并出现在会话的产物卡上。

约束（决定了整体方案）：

1. **模型不写文件、不写代码**。技能包脚本在本仓库被硬性禁用（`SKILL_SCRIPTS_DISABLED`），
   也没有容器沙箱；让模型输出 Python/JS 去调 `python-pptx` 等于绕过治理。
2. **二进制不进治理台账、不进会话日志**。台账是 append-only JSON/MySQL，只适合元数据；
   产物内容必须走 Artifact Store（旁路存储）。
3. **fail-closed**：能力注册、PEP、审批、审计四道闸门对 Office 工具同样生效；
   未登记能力、未声明工具、未授权成员一律拒绝，不做「演示模式例外」。
4. **确定性**：同一 Spec + 同一编译器版本必须产出同一 `sha256`。这是去重、改稿链（parentId）
   与「下载内容可校验」的前提。

**非目标（v1 不做）**：

- 不做 Office 文件的「读入 → 编辑 → 回写」既有文档（只做新建与基于 Spec 的改稿）。
- 不做 LibreOffice/OnlyOffice 协同编辑；高保真预览在 M-C 评估，v1 提供基于 Spec 的降级预览（§10.1）。
- 不做任意版式（自由画布、任意坐标）。版式由模板 + 槽位决定，模型只填内容。
- 不做公式、宏、外部链接、远程图片（见 §10）。
- 不做高合规会话内的 Office 生成（v1 明确不可用，不静默降级）。

## 2. 为什么不复用现有的三个 Office 相关包

| 候选 | 实际能力 | 结论 |
|---|---|---|
| `dsh-office-kit` | 转换/渲染（LibreOffice 驱动），不生成 OOXML | 只能当 M-C 的预览侧车，不能当生成器 |
| `dsh-tool-document@0.2.3-alpha.3` | 自带工具注册，版本与本仓 `0.3.0-rc.4` 内核不匹配 | 引入即绕过 G1/G2 治理链，否决 |
| `dsh-skill-office` | 依赖 Python + shell 执行脚本 | 本仓禁用技能脚本且无容器沙箱，否决 |

因此：**自己写编译器**。编译器是纯函数（Spec → OOXML 字节），不执行模型产物中的任何代码，
天然适配 fail-closed 与审计。

## 3. 四段式架构

```
对话
 └─ 模型只写「文档 Spec」（JSON，数据）
      │  office.begin / office.write / office.validate
      ▼
   草稿区（会话内，内存 + 过期回收，不落盘正文）
      │  office.render
      ▼
   编译器（确定性 OOXML 写入器，无第三方运行时）
      │  产出 bytes + lint 报告
      ▼
   Artifact Store（内容寻址）──► tool.result.artifactRefs
      │                              │
      │                              ▼
      │                        端侧产物卡（下载票据）
      ▼
   审计（artifact.create / artifact.download / office.render.failed）
```

职责边界：

- **模型**：只产出结构化数据（标题、要点、表格、图表数据）。不接触 XML、路径、文件名规则。
- **编译器**：只信任 Spec 的**形状**（schema 校验）与**限额**，不执行任何字符串为代码；
  文本一律作为 `w:t` / `a:t` 文本节点写入并做 XML 转义。
- **控制面**：能力/工具/审批/配额/审计；渲染失败返回结构化 lint，让模型自己修，不把异常抛给用户。
- **Artifact Store**：唯一保存二进制的地方；只回引用，不回内容。

## 4. 文档 Spec v1

### 4.1 公共结构

```jsonc
{
  "specVersion": 1,              // 必填，恒为 1
  "kind": "pptx",                // pptx | docx | xlsx
  "title": "三季度治安态势分析",   // 必填，≤ 60 字
  "author": "陈可",               // 可选，≤ 32 字
  "theme": "gov-blue",           // 可选，theme id（部署侧白名单）
  "locale": "zh-CN",             // 可选，默认 zh-CN；决定字体与日期格式
  "meta": { "sensitivity": "internal" }, // 可选，仅字符串值，≤ 8 个键
  "slides": [],                  // kind=pptx 必填
  "blocks": [],                  // kind=docx 必填
  "sheets": []                   // kind=xlsx 必填
}
```

规则：

- 未知字段一律**拒绝**（`SPEC_INVALID` + `path`），防止模型「多写一点」被静默忽略。
- 字符串统一 NFC 规范化、去控制字符（`\u0000-\u001f`，换行仅允许 `\n`）。
- 单个 Spec ≤ **512 KiB**（UTF-8 JSON），超出 `OFFICE_LIMIT_EXCEEDED`。
- 所有 `title` ≤ 60 字；`bullets[].text` ≤ 120 字；表格单元格 ≤ 500 字。

### 4.2 pptx：8 种版式（M-A 交付 6 种，chart/image 随 M-B 交付）

```jsonc
{ "layout": "cover",    "title": "…", "subtitle": "…", "date": "2026-09-30", "presenter": "…" }
{ "layout": "section",  "title": "…", "index": 2 }
{ "layout": "bullets",  "title": "…", "bullets": [{ "text": "…", "level": 0, "emphasis": true }], "note": "…" }
{ "layout": "two-column", "title": "…",
  "left":  { "heading": "现状", "bullets": [{ "text": "…" }] },
  "right": { "heading": "对策", "bullets": [{ "text": "…" }] } }
{ "layout": "table",    "title": "…", "columns": ["维度", "本期", "环比"], "rows": [["案件量", "1,204", "-3.2%"]], "note": "…" }
{ "layout": "summary",  "title": "…", "points": [{ "text": "…" }] }
{ "layout": "chart",    "title": "…",
  "chart": { "type": "bar", "categories": ["7月","8月","9月"],
             "series": [{ "name": "案件量", "values": [120, 98, 86] }] } }   // M-B
{ "layout": "image",    "title": "…",
  "image": { "blobId": "art-…", "alt": "…", "fit": "contain" } }             // M-B，仅 Artifact Store 内的 image/*
```

- `level` ∈ `[0,2]`；一页 `bullets` ≤ 6 条、总字符 ≤ 480；`two-column` 每列 ≤ 4 条。
- `table` 列数 ≤ 6，行数 ≤ 8（页内），单元格 ≤ 500 字。
- `chart` 系列 ≤ 4，分类 ≤ 12，`values.length === categories.length`。
- `image.blobId` 必须属于**同一会话**的产物且 `mime` 为 `image/png|jpeg|webp`；不解析远程 URL。

### 4.3 docx：线性块

```jsonc
{ "type": "heading",   "level": 1, "text": "一、总体态势" }        // level 1..3
{ "type": "paragraph", "text": "…", "align": "left|center|justify" }
{ "type": "bullets",   "items": [{ "text": "…", "level": 0 }] }    // 有序列表用 "numbers"
{ "type": "table",     "columns": ["…"], "rows": [["…"]], "header": true }
{ "type": "pagebreak" }
{ "type": "quote",     "text": "…" }
```

- `blocks` ≤ 80；`heading` 必须从 1 开始且不跳级（`HEADING_ORDER`）。
- 不支持图片与公式（`UNSUPPORTED_BLOCK`），M-B 再评估。

### 4.4 xlsx：工作表 + 行数据

```jsonc
{ "name": "月度统计", "freezeHeader": true,
  "columns": [{ "header": "月份", "type": "text", "width": 12 }, { "header": "案件量", "type": "number" }],
  "rows": [["7月", 120], ["8月", 98], ["9月", 86]] }
```

- `sheets` ≤ 10；单表行数 ≤ 5000；总单元格 ≤ 50,000；表名 ≤ 31 字符且匹配 `[^\][:*?/\\]+`。
- **禁止公式**（v1）：任何以 `=` 开头的字符串按普通文本写入，但会产出 `FORMULA_NOT_ALLOWED` 错误，
  要求模型给数值。原因见 §10。
- 不写宏、不写外部连接、不做数据透视。

## 5. 工具 API

工具名与参数全部走 G1 目录 + G2 能力注册两道关；未登记返回 `CAPABILITY_NOT_REGISTERED`。
工具 `trust` 均为 `trusted`（进程内执行，不落盘工作区），`timeoutMs`：`begin/write/validate` 5s，
`render` 30s。

| 工具 | 入参 | 出参 | 说明 |
|---|---|---|---|
| `office.begin` | `{ kind, title, theme?, template? }` | `{ docId, limits, specVersion }` | 建草稿；每会话 ≤ 20 个，闲置 1h 回收 |
| `office.write` | `{ docId, ops: [{ op: "set" \| "append" \| "remove", path, value? }] }` | `{ docId, revision, summary }` | JSON Pointer 子集；`append` 只支持数组容器（`/slides`、`/blocks`、`/sheets`、`/slides/0/bullets` …） |
| `office.validate` | `{ docId }` | `{ ok, issues: LintIssue[], stats }` | 只跑 schema + lint，不编译；模型自检用 |
| `office.render` | `{ docId, fileName?, parentId? }` | `{ artifactId, name, mime, size, digest, pages, issues }` | 编译并写入 Artifact Store；同 `docId + revision + compilerVersion` 幂等 |
| `office.inspect` | `{ artifactId }` | `{ kind, revision, version, theme, outline }` | 读回已落库 Spec，只返回大纲（`{ path, layout\|type, title, count }`），输出 ≤ 8 KiB；不返回正文 |
| `office.list` | `{ limit? }` | `{ artifacts: [{ artifactId, name, kind, version, parentId, createdAt, expiresAt }] }` | 本会话最近产物，默认 10、上限 50；只含当前会话 |
| `office.revise` | `{ artifactId, ops: [...], fileName? }` | 同 `render`，附 `version` | 读回原 Spec，应用 JSON Pointer 补丁后重编译，`parentId` 指向旧产物 |

约定：

- `docId` 形如 `doc-<uuid>`，绑定**创建它的会话**；跨会话使用返回 `OFFICE_SPEC_INVALID`（不泄露存在性）。
- `revision` 每次写操作 +1；`render` 在 revision 未变化且已渲染过时直接返回上次产物（callId 幂等之外的第二层幂等）。
- `render` 的 `issues` 是**非阻断**警告（例如 `TEXT_OVERFLOW` 的近似估计）；有 `error` 级问题时
  不产出文件，返回 `OFFICE_SPEC_INVALID` 且 `detail.issues` 带全部问题，最多 20 条。
- 文件名由 `office.render` 的 `fileName` 或 `title` 派生，扩展名由 `kind` 强制；服务端
  `sanitizeArtifactName` 再清洗一次，模型给的路径分隔符不会进入存储。
- `office.revise` 的 `kind` 不可变：补丁试图改 `/kind` 时返回 `OFFICE_SPEC_INVALID` 并带 `path`；
  `artifactId` 必须属于当前会话，跨会话与不存在一律按 `ARTIFACT_NOT_FOUND`（404），不区分「不存在」与「无权」；
  `ops[].path` 不存在或父容器类型不符时返回 `OFFICE_SPEC_INVALID` 并带 `path`。
- 同一 `artifactId` 允许并发分叉：两个 turn 同时改稿会得到两个 `parentId` 相同的产物，不引入服务端锁；
  端侧按 `parentId` 展示版本链，而不是线性「第 N 版」。

## 6. 编译器实现要求

`packages/office-compiler`（新包，纯 TS，无系统依赖）：

1. **写 OOXML 而不是渲染**：自己拼 `[Content_Types].xml`、`_rels/.rels`、`ppt/presentation.xml`、
   `slides/slideN.xml`、`docProps/*`（docx/xlsx 同构）。用仓库已有的 zip 写入能力；
   若没有，新增 `zip-writer`（deflate 用 `node:zlib`，不引第三方）。
2. **确定性**：zip 条目顺序固定、`mtime` 固定为 `1980-01-01T00:00:00Z`、不写 OS 属性、
   不写 `docProps/app.xml` 里的时间戳（或写固定值）。`sha256` 因此可复现。
3. **主题与字体**：只写字体名（`Noto Sans CJK SC` / `Microsoft YaHei` 按 locale 回退），
   **不嵌入字体**（体积与授权风险）。字宽估算用内置 CJK/Latin 度量表，供 `TEXT_OVERFLOW` 使用。
4. **版式即坐标**：每个 layout 一个固定槽位表（EMU 坐标），模型只填槽；超出槽位容量先 lint 再截断，
   截断必须带 `TEXT_OVERFLOW` 警告，禁止静默截断。
5. **图表**：只生成内嵌的 `c:chart` + 缓存数值（无外部工作簿链接）；`xlsx` 生成共享字符串或内联字符串，
   不写公式、不写 `calcChain`。
6. **资源上限**：编译期监控内存（≤ 256 MiB）与时间（30s），超时 `OFFICE_TIMEOUT`；
   进程内并发 2 个、排队 16 个，超限 `OFFICE_BUSY`（429 + `retry-after`）。
7. **可测试性**：编译器对固定 Spec 的字节输出作为 fixture 校验 `sha256`；lint 规则单测覆盖每条错误码。

## 7. Lint 规则（模型自修复的反馈面）

| code | 级别 | 触发 | 修复建议（回给模型） |
|---|---|---|---|
| `SPEC_INVALID` | error | schema 不符 / 未知字段 / 类型错误 | 按 `path` 修正字段 |
| `LIMIT_EXCEEDED` | error | 超出 §8 任一项 | 精简到限额内 |
| `UNSUPPORTED_BLOCK` | error | v1 未支持的 block/layout | 换用已支持类型 |
| `TEXT_OVERFLOW` | warning | 估算占位超出槽位容量 | 缩短文本或拆页 |
| `TOO_MANY_BULLETS` | warning | 一页 > 6 条 | 合并或拆页 |
| `TITLE_TOO_LONG` | error | 标题 > 60 字 | 缩短标题 |
| `EMPTY_SLOT` | warning | 必填槽位为空（如 bullets 空数组） | 补内容或删页 |
| `DUPLICATE_TITLE` | warning | 相邻页标题重复 | 合并或改标题 |
| `TABLE_TOO_WIDE` | warning | 列数 > 6 或单元格超长 | 精简列/单元格 |
| `CHART_TOO_MANY_SERIES` | warning | 系列 > 4 | 合并系列 |
| `CHART_LENGTH_MISMATCH` | error | `values` 与 `categories` 不等长 | 补齐数据 |
| `HEADING_ORDER` | error | docx 标题跳级 | 调整 level |
| `SHEET_NAME_INVALID` | error | 表名非法/重复 | 改名 |
| `FORMULA_NOT_ALLOWED` | error | xlsx 单元格以 `=` 开头 | 改为数值/文本 |

`office.validate` 与 `office.render` 返回同一套 `issues`：`{ path, code, severity, message }`。
工具结果的 `summary` 只放「产出了什么/哪里错了」的短句，问题清单放 `output.issues`（模型可见），
**不把 Spec 正文回显**（避免上下文膨胀与二次泄露）。

## 8. 限额与并发（预算表）

| 维度 | 限额 | 错误码 |
|---|---|---|
| Spec JSON | ≤ 512 KiB | `OFFICE_LIMIT_EXCEEDED` |
| pptx 页数 | ≤ 30 | 同上 |
| docx 块数 | ≤ 80 | 同上 |
| xlsx 表数 / 单表行 / 总单元格 | 10 / 5,000 / 50,000 | 同上 |
| 单页 bullets / 每列 bullets | 6 / 4 | lint `TOO_MANY_BULLETS` |
| 表格列 / 页内行 | 6 / 8 | lint `TABLE_TOO_WIDE` |
| 单次编译 | 30s，内存 256 MiB | `OFFICE_TIMEOUT` / `OFFICE_COMPILE_FAILED` |
| 进程内并发 / 队列 | 2 / 16 | `OFFICE_BUSY` |
| 单产物 | Artifact Store 默认 100 MiB（Office 实际 < 20 MiB） | `ARTIFACT_TOO_LARGE` |
| 草稿数 / 会话 | 20 个，闲置 1h 回收 | `OFFICE_LIMIT_EXCEEDED` |

## 9. 产物契约（已交付，O1）

`ArtifactRef`（协议层，`packages/protocol/src/entries.ts`）：

```ts
{ id: string; digest: string; size: number; mime: string; name?: string; createdAt?: string }
```

- `tool.result.artifactRefs`：工具成功后由内核写入，随条目落库并投影到端侧；**不落二进制**。
- 元数据：`GET /app/api/artifacts/:id` → `{ artifact: { id, sessionId, name, mime, size, digest, createdAt, expiresAt, status, tool, parentId } }`。
- 权限：**只随会话 owner**。产物记录只有 `sessionId`，每次访问读会话 Document 判定 owner；
  非 owner 一律 404（不区分「不存在」与「无权」）。
- 保留期：Artifact Store 默认 30 天（`retentionMs` 可配）；到期的记录 `status=expired`，
  内容在 `purgeExpired()` 或再次访问时回收。治理台账的 `artifactPolicy` 与 Store 的对齐由 O4 统一（§15 风险 3）：
  管理台 `GET /admin/api/artifacts` 返回 Store `stats()` 实况与最近 20 条产物元数据（`storeArtifacts`，不含内容），
  `POST /admin/api/artifacts/cleanup` 非演练时同步 `purgeExpired()`，并把 `storeRemoved` / `storeFreedBytes` 写进响应与 `cleanup.run` 审计。
- 幂等：同一 `sessionId + callId` 重复 `put` 返回首次记录（工具重试不产生重复产物）。
- 存储布局（文件后端）：`<dataDir>/artifacts/objects/<sha256>` + `tmp/` + append-only `index.ndjson`；
  写入顺序「临时文件 → rename → 追加索引并 fsync」，回放时丢弃尾部半行。

### 9.1 Spec 旁路存储（O3a）

- 布局：`<dataDir>/office/specs/<sha256>.json`，内容寻址、只存规范化 Spec 的 UTF-8 字节；
  同一 Spec 重复写入无副作用。无 `dataDir` 时退化为进程内存储（重启后改稿链不可用）。
- 引用：`office.render` / `office.revise` 成功时把 `meta.specRef = { digest, bytes }` 写进产物元数据；
  产物正文与 Spec 正文都不进治理台账、会话日志与审计。
- 保留期：Spec **随产物 `expiresAt`**；产物过期或 `purgeExpired()` 回收后，Spec 不再保证可读。
  读取已过期的 `artifactId` 返回 `ARTIFACT_EXPIRED`，提示模型重新生成，不回退为新建。
- `office.inspect` / `office.revise` 只按 `artifactId` 回读：先校验会话归属，再按 `meta.specRef.digest`
  取 Spec；缺 `specRef` 或 Spec 已回收时返回 `OFFICE_SPEC_INVALID`。

## 10. 下载、预览与鉴权（O1 / O4b）

端侧 `<a download>` 不能加 `x-pobuddy-user`，所以下载走**短期票据**：

```
POST /app/api/artifacts/:id/ticket          # 需要 x-pobuddy-user，且是会话 owner
→ 200 { artifactId, name, mime, size, expiresAt, token, url }

GET  /app/api/artifacts/:id/content?ticket=…   # 票据即凭证，不需要请求头
→ 200 application/octet-stream 或白名单 MIME + Content-Disposition: attachment
```

- 票据 = `base64url(payload) + "." + HMAC-SHA256(payload)`；payload `{ a: artifactId, m: memberId, e: exp }`，
  TTL 取治理策略 `artifactPolicy.presignedTtlSeconds`（默认 300s，夹取 30–3600s）。
- 校验：签名（`timingSafeEqual`）→ 过期 → `artifactId` 绑定 → 成员仍 active → 会话 owner。
  任何一步失败：`ARTIFACT_TICKET_INVALID` 400 / `ARTIFACT_NOT_FOUND` 404 / `ARTIFACT_EXPIRED` 410。
- 同一路径也支持带 `x-pobuddy-user` 的**会话身份直连**（脚本/接口场景），审计标记 `via=session`。
- 响应头固定 `cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer`；
  MIME 不在白名单（docx/xlsx/pptx/pdf/png/jpeg/webp/text/markdown/csv）时降级 `application/octet-stream`。
- v1 不支持 `Range`；大文件断点续传不在产物场景内。

### 10.1 Spec 降级预览（O4b）

```
GET /app/api/artifacts/:id/preview     # 需要 x-pobuddy-user，且是会话 owner
→ 200 text/html; charset=utf-8        # 自包含 HTML，无脚本
```

- 只读产物 `meta.specRef` 指向的规范化 Spec，由 `@pobuddy/office-compiler` 的 `previewHtml()` 渲成
  PPTX 幻灯片 / DOCX 正文 / XLSX 表格；**不解析 OOXML、不调用 LibreOffice**，因此侧车缺失不影响预览与下载。
- 同会话 `image/png|jpeg|webp` 产物以 `data:` URL 内联，总预算 16 MiB；缺图或超额时显示占位说明，不阻断其余内容。
- 响应固定 `cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer` 与
  `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`；
  HTML 内另带同名 CSP meta。端侧放进 `sandbox=""` iframe，脚本与同源访问均被禁止。
- 权限与会话 owner 一致：非 owner 一律 `ARTIFACT_NOT_FOUND` 404；已过期 `ARTIFACT_EXPIRED` 410。
- 端侧建会话（`/app/api/sessions`）在 Office 启用、工具执行开关开启且模型 `supportsTools` 时自动声明 7 个 `office.*`，
  并追加一条精简工作流提示（`begin → write → render`，禁止用 python-docx / python-pptx 代码替代）；
  专家会话仍以专家版本的工具集与系统提示为准，不隐式追加。
- **语义边界**：这里的「预览」是内容与结构预览，不等于 OOXML 渲染；CJK 字体、分页、图表细节以下载文件为准。
  高保真预览（LibreOffice → PDF/缩略图）仍按 M-C 侧车推进。

## 11. 安全清单

| 面 | 措施 |
|---|---|
| 宏 / 可执行 | 只写 `docx/xlsx/pptx`，不写 `docm/xlsm/pptm`；`mime` 白名单校验 |
| 公式注入 | v1 禁止公式与 `calcChain`；杜绝 `WEBSERVICE` / `HYPERLINK` / `FILTERXML` / `RTD` / `DDE` / `IMPORT*` |
| 外部关系 | 包内 `_rels` 只允许内部 target；不写外链、不写远程模板 |
| 远程图片 | 只接受同会话 `image/*` 产物（blobId）；不解析 URL、不下载外网资源 |
| XML 攻击 | 不解析任意 XML 输入（只写不读）；若 M-B 读回，禁用 DTD/外部实体 |
| zip 炸弹 | 读取时限制条目数 ≤ 5,000、单条目 ≤ 32 MiB、解压总量 ≤ 4× 上限、压缩比 ≤ 200 |
| 路径穿越 | 文件名走 `sanitizeArtifactName`；存储键只有 `sha256`，不接受模型给路径 |
| 内容泄露 | 审计只记 id/大小/耗时/错误码，不记正文；`meta` 只放格式与页数 |
| 高合规会话 | Office 工具随 `toolRoute` 的容器放置要求一并拒绝（v1 明确「不可用」） |
| DLP | 生成前对 Spec 文本跑 DLP（M-B 接线）；命中高敏规则直接拒绝并审计 |
| 预览 XSS | Spec 文本全部 HTML 转义；预览响应带 `default-src 'none'` CSP，端侧 `sandbox=""` iframe，不加载外部资源 |

## 12. 审计事件

| action | 触发 | detail（不含正文） |
|---|---|---|
| `artifact.create` | `office.render` / `office.revise` 成功 | `{ artifactId, kind, pages, bytes, digest, compilerVersion, ms }` |
| `artifact.download` | 每次下载（已交付） | `{ bytes, via, sessionId }` |
| `artifact.ticket.issue` | 签发票据（**只写运行日志**，不写审计，避免每点一次多一条） | —— |
| `office.render.failed` | 编译失败 / lint error | `{ kind, code, issueCodes[], specDigest, ms }` |
| `office.revise` | 改稿成功 | `{ artifactId, parentId, ops, specDigest, ms }`（不记正文） |
| `office.spec.denied` | 能力/审批/合规拒绝 | `{ reason, sessionId }` |
| `cleanup.run` | 管理台执行/演练产物清理 | `{ kind, dryRun, freedBytes, storeRemoved?, storeFreedBytes?, storeError? }` |

## 13. 分阶段落地计划

### M-A（PPTX 优先，3–4 pw）—— 已交付

- `packages/office-compiler`：zip 写入器 + pptx 6 版式（cover/section/bullets/two-column/table/summary）+ 主题 1 套；
- lint 引擎（§7 全表，chart 相关除外）；`office.begin/write/validate/render` 四工具；
- 能力注册（`office.*` 默认 `trusted`）+ 管理台可见；产物接入 O1 链路（产物卡直接可用）；
- e2e：对话 → 生成 → 下载 → 用 `unzip -t` 校验包结构 + `sha256` 复现；
- 验收：同一 Spec 两次 render 的 digest 相同；超限/非法 Spec 返回结构化 issues 且不产文件。

### M-B（DOCX + XLSX + 改稿，3–4 pw）—— 已交付

- docx 6 种块、xlsx 表/列类型与数值格式；chart/image 版式；
- `office.revise` 与 `parentId` 链（产物卡显示「第 N 版」）；
- DLP 预检接入；`artifact.create` 独立审计；
- e2e：改稿生成新产物且旧产物仍可下载；xlsx 公式被拒绝。

### M-C（模板 / 预览 / 规模化，3–5 pw）—— 部分交付

- 模板与主题来自治理策略（部署侧白名单，禁止模型自定义主题）；
- 预览：v1 已提供 Spec 降级预览（§10.1）；LibreOffice 侧车（可选，失败不影响下载）生成 PDF/缩略图仍待外部依赖；
- 视觉反馈：需模型目录增加 `supportsVision`（当前 `ModelRecord` 无此字段），用 VLM 判断「是否溢出」；
- Artifact Store 后端扩展（S3/MinIO）；保留策略对齐与管理台产物页已交付，见下方注记；
- 并发 worker 池（编译进程隔离），`OFFICE_BUSY` 背压。

> 2026-12-27：M-C 的主题白名单、并发池、保留期对齐与管理台产物页已随 O4 落地；
> 2026-12-28：Spec 降级预览随 O4b 落地（`/app/api/artifacts/:id/preview`、产物卡「预览」与端侧自动声明 `office.*`）；
> LibreOffice 高保真预览、S3/MinIO 与 `supportsVision` 视觉反馈仍未启用，见 [`TODO.md`](TODO.md) T16–T18。

合计 **9–13 pw**（未含产物链 O1 的 1.5 pw，也未含改稿前置的 Spec 持久化与 `office.inspect`/`list`，后者见 [`TODO-office.md`](TODO-office.md) O3a/O5）；若只做「PPTX 演示版」约 2 pw。

## 14. 验收矩阵映射

| 编号 | 验收 | 位置 |
|---|---|---|
| O1 | 工具产物引用、票据下载、跨成员 404、下载审计 | `tests/e2e/artifacts.test.ts`（已交付） |
| O2 | PPTX 生成：8 版式、确定性 digest、lint 反馈 | `tests/e2e/office-pptx.test.ts`（已交付） |
| O3a | 跨轮改稿：`parentId` 正确、旧产物仍可下载、跨会话 404、`inspect`/`list` 可用 | `tests/e2e/office-revise.test.ts`（已交付） |
| O5 | 契约补充：Spec 存储、`inspect`/`list` 工具面、`revise` 语义 | 本文 §5 / §9.1 / §12 |
| O3b | DOCX/XLSX 生成、公式拒绝、chart/image 限额 | `tests/e2e/office-docs.test.ts`（已交付） |
| O4 | 模板白名单、预览失败降级、配额与背压、管理台产物页 | 白名单/并发池/保留期/产物页已交付；LibreOffice 高保真预览与 S3 待外部依赖（`TODO.md` T16 / T18） |
| O4b | 对话页自动声明 `office.*`、Spec 降级预览、跨成员 404 | `tests/e2e/office-preview.test.ts`（已交付） |

## 15. 风险与未决

1. **CJK 字体度量**：`TEXT_OVERFLOW` 是估算，真实渲染可能仍溢出。缓解：保守槽位容量 + M-C 视觉反馈。
2. **OOXML 兼容性**：WPS/Office/Google Slides 对 chart 与主题的容错不同；M-A 用最小元素集，逐版本回归。
3. **保留期双写**：治理 `artifactPolicy.retentionDays` 与 Store `retentionMs` 曾各自生效，
   **O4** 已统一为「治理策略下发 → Store 执行」；管理台产物页直接读 Store `stats()`，执行清理时同步 `purgeExpired()`，
   台账（显式登记项）与 Store（实际对象）的差异并排展示，不互相掩盖。
4. **视觉反馈前置条件**：模型目录没有 `supportsVision`，M-C 前无法做 VLM 自检（不阻塞 M-A/M-B）。跟踪项见 [`TODO.md`](TODO.md) T17。
5. **能力双开关摩擦**：部署侧登记工具 + 治理侧登记能力是刻意设计，但会让新环境首次使用失败；
   管理台「能力与路由」页已展示部署工具、漏登记工具与两条失败路径（创建会话 `unknown tools`、
   执行 `CAPABILITY_NOT_REGISTERED`）的修复步骤（2026-12-27）。
6. **图片/图表的资产来源**：v1 无附件上传，image 版式只能引用同会话已有产物；M-B 视附件能力（T9）进度决定是否开放。
7. **Spec 预览保真度**：HTML 预览按 Spec 重建，不等同于 OOXML 渲染（字体、分页、图表细节可能有差异）；
   已通过预览页说明与「以下载文件为准」文案显式告知。高保真需 M-C 的 LibreOffice 侧车（`TODO.md` T16）。
