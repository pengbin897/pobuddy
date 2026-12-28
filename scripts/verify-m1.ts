/**
 * 验收矩阵执行器：把设计文档阶段 0/1 的每条验收标准、端侧 P1 工作台（WebUI 测试形态）
 * 以及阶段 3 管理台主线映射到可执行测试，逐条运行并输出 PASS/FAIL 矩阵。
 * 用于本地与 CI 的单条命令验收入口。
 */
import { spawnSync } from 'node:child_process'

interface AcceptanceItem {
  readonly id: string
  readonly title: string
  readonly file: string
}

const ITEMS: readonly AcceptanceItem[] = [
  { id: '0.1', title: '服务端托管 DSH kernel，跑通完整 turn 并全部落库', file: 'tests/e2e/turn-roundtrip.test.ts' },
  { id: '0.2', title: '最小 WS 执行端：远程工具调用 + 被杀后结构化错误', file: 'tests/e2e/remote-exec-kill.test.ts' },
  { id: '0.3', title: '单写者 Session Store：原子提交 + kill -9 后续跑无重复', file: 'tests/e2e/crash-resume.test.ts' },
  { id: '1.1', title: 'Session Store 契约（内存 + 文件日志；MySQL 见 pnpm test:store:mysql）', file: 'packages/session-store/src/store.test.ts' },
  { id: '1.1a', title: '提交原子性：尾部撕裂整批丢弃', file: 'packages/session-store/src/backends/file-journal.test.ts' },
  { id: '1.2', title: 'Durable Task：重试/终结/取消/检查点', file: 'packages/durable-task/src/scheduler.test.ts' },
  { id: '1.3', title: 'Kernel Host：turn、LRU 逐出、取消传播', file: 'packages/dsh-kernel/src/host.test.ts' },
  { id: '1.4a', title: '取消端到端 < 1s', file: 'tests/e2e/cancel-propagation.test.ts' },
  { id: '1.4b', title: '凭证隔离：密钥不出网关', file: 'tests/e2e/credential-isolation.test.ts' },
  { id: '1.5', title: 'Attach：断线续传、只读拒写、resync', file: 'tests/e2e/attach-resume.test.ts' },
  { id: '1.6', title: '分叉与 reset', file: 'tests/e2e/fork-reset.test.ts' },
  { id: '1.7', title: '工具执行与审批挂起：声明→执行→审计、挂起→批准/拒绝', file: 'tests/e2e/tool-execution.test.ts' },
  { id: '2.1', title: '端侧工作台：测试形态、隔离、续传、只读、恢复', file: 'tests/e2e/client-app.test.ts' },
  { id: '3.3', title: '治理台账：RBAC、策略版本、审批链、配额、弱投影、审计导出', file: 'packages/governance/src/service.test.ts' },
  { id: '3.6', title: '管理台 HTTP：CSP、登录、边界留痕、只读 503、配额 429', file: 'tests/e2e/admin-console.test.ts' },
  { id: '3.7', title: 'Provider/模型目录：密钥只写不读、可见性门禁、网关按目录路由与超限拒绝', file: 'tests/e2e/model-gateway-provider.test.ts' },
  { id: '3.8', title: '治理台账 schema v1→v2 迁移与审计落盘', file: 'packages/governance/src/store.test.ts' },
  {
    id: 'M1–M7',
    title: '连接器 / MCP：工具可见与执行、断连/超时、越权、凭证隔离',
    file: 'tests/e2e/mcp-connector.test.ts',
  },
  {
    id: 'S1–S7',
    title: '技能包：登记→发布→挂载→加载、授权、升级确认、脚本拒绝',
    file: 'tests/e2e/skills.test.ts',
  },
  {
    id: 'E1–E8',
    title: '专家 / Agent：发布→授权→会话绑定与版本锁定、下架、草稿生成',
    file: 'tests/e2e/experts.test.ts',
  },
  {
    id: 'O1',
    title: '产物链：工具产物引用、票据下载、跨成员 404、下载审计',
    file: 'tests/e2e/artifacts.test.ts',
  },
  {
    id: 'O2',
    title: 'PPTX：6 版式、确定性 digest、lint 反馈、非法 Spec 不产文件',
    file: 'tests/e2e/office-pptx.test.ts',
  },
  {
    id: 'O2a',
    title: 'Office 编译器：确定性 zip、XML 转义、lint 规则',
    file: 'packages/office-compiler/src/office.test.ts',
  },
  {
    id: 'O3a',
    title: '跨轮改稿：parentId 正确、旧产物可下载、inspect/list/revise、跨会话 404',
    file: 'tests/e2e/office-revise.test.ts',
  },
  {
    id: 'O3b',
    title: 'DOCX/XLSX、chart/image、公式拒绝与 DLP 预检',
    file: 'tests/e2e/office-docs.test.ts',
  },
  {
    id: 'O4',
    title: '主题白名单、并发背压与保留期下发',
    file: 'apps/control-plane/src/office/service.test.ts',
  },
  {
    id: 'O4a',
    title: '管理台产物页：Store stats() 实况、清理同步回收、漏登记能力引导',
    file: 'packages/governance/src/service.test.ts',
  },
  {
    id: 'O4b',
    title: '对话页 Office 闭环：自动声明 office.*、Spec 预览、跨成员 404',
    file: 'tests/e2e/office-preview.test.ts',
  },
  {
    id: 'X2',
    title: '四维配额出口强制：session > member > model > org、429 + retry-after、用量结算',
    file: 'tests/e2e/quota-gateway.test.ts',
  },
]

function run(file: string): boolean {
  const result = spawnSync('npx', ['vitest', 'run', file, '--reporter=dot'], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, CI: 'true' },
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.status !== 0) {
    process.stdout.write(`${output.slice(-2000)}\n`)
  }
  return result.status === 0
}

let failures = 0
const rows: { id: string; title: string; ok: boolean }[] = []
for (const item of ITEMS) {
  process.stdout.write(`▶ ${item.id} ${item.title} … `)
  const ok = run(item.file)
  process.stdout.write(ok ? 'PASS\n' : 'FAIL\n')
  if (!ok) failures += 1
  rows.push({ id: item.id, title: item.title, ok })
}

process.stdout.write('\nM1 验收矩阵\n')
for (const row of rows) {
  process.stdout.write(`  ${row.ok ? '✓' : '✗'} ${row.id.padEnd(6)} ${row.title}\n`)
}
process.stdout.write(failures === 0 ? '\n全部通过。\n' : `\n${failures} 项失败。\n`)
process.exit(failures === 0 ? 0 : 1)
