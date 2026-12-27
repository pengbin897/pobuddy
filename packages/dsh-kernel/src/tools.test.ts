import { describe, expect, it } from 'vitest'
import {
  asCallId,
  asSessionId,
  type ExecHost,
  type ExecInvokeRequest,
  type ExecInvokeResult,
  type JsonObject,
} from '@pobuddy/protocol'
import { createKernelToolRuntime, summarizeToolArgs, type KernelApprovalOutcome, type KernelApprovalWait, type KernelToolDecision } from './tools.ts'
import { projectKernelEvent } from './host.ts'

const sessionId = asSessionId('sess-tools')

interface Recorded {
  readonly callId: string
  readonly tool: string
  readonly ok: boolean
  readonly paramsSummary: string
  readonly artifactRefs?: readonly { readonly id: string; readonly digest: string; readonly size: number; readonly mime: string }[]
}

function fakeHost(
  handler: (request: ExecInvokeRequest) => ExecInvokeResult | Promise<ExecInvokeResult> = (request) => ({
    callId: request.callId,
    ok: true,
    output: { echoed: String(request.args['text'] ?? '') },
  }),
): { host: ExecHost; requests: ExecInvokeRequest[]; cancelled: string[] } {
  const requests: ExecInvokeRequest[] = []
  const cancelled: string[] = []
  return {
    requests,
    cancelled,
    host: {
      kind: 'in-process',
      async invoke(request) {
        requests.push(request)
        return handler(request)
      },
      async cancel(callId) {
        cancelled.push(String(callId))
      },
    },
  }
}

const descriptor = {
  name: 'platform.echo',
  description: '回显文本',
  trust: 'trusted' as const,
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  } satisfies JsonObject,
}

function build(options: {
  host?: ExecHost
  policy?: {
    authorize: (input: unknown) => KernelToolDecision | Promise<KernelToolDecision>
    awaitDecision?: (input: KernelApprovalWait) => KernelApprovalOutcome | Promise<KernelApprovalOutcome>
    record?: (input: Recorded) => void
  }
} = {}) {
  const fake = fakeHost()
  const host = options.host ?? fake.host
  const records: Recorded[] = []
  const policy = {
    authorize: (input: unknown) => options.policy?.authorize(input) ?? { decision: 'allow' as const },
    ...(options.policy?.awaitDecision === undefined ? {} : { awaitDecision: options.policy.awaitDecision }),
    record: (input: Recorded) => {
      records.push(input)
      options.policy?.record?.(input)
    },
  }
  const runtime = createKernelToolRuntime({
    sessionId,
    cwd: '/tmp',
    descriptors: [descriptor],
    resolveRoute: () => ({ allowed: true as const, host }),
    policy,
  })
  return { runtime, fake, records }
}

describe('KernelToolRuntime（G1–G3）', () => {
  it('描述符编译为模型工具，执行经 ExecHost 并回传结果', async () => {
    const { runtime, fake, records } = build()
    expect(runtime.definitions.map((definition) => definition.name)).toEqual(['platform.echo'])
    expect(runtime.definitions[0]?.parameters).toMatchObject({ type: 'object' })

    const value = await runtime.definitions[0]!.execute(
      { text: '你好' },
      { callId: asCallId('call-1'), signal: new AbortController().signal } as never,
    )

    expect(value).toEqual({ echoed: '你好' })
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]).toMatchObject({ tool: 'platform.echo', sessionId, cwd: '/tmp' })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ tool: 'platform.echo', ok: true, paramsSummary: summarizeToolArgs({ text: '你好' }) })
  })

  it('未声明的工具与无执行端都 fail-closed', async () => {
    const runtime = createKernelToolRuntime({
      sessionId,
      cwd: '/tmp',
      descriptors: [descriptor],
      resolveRoute: () => undefined,
    })

    const unknown = await runtime.decide({ callId: 'c1', name: 'mcp.other.call', args: {} })
    expect(unknown).toMatchObject({ kind: 'deny', info: { code: 'TOOL_NOT_FOUND' } })

    const unrouted = await runtime.decide({ callId: 'c2', name: 'platform.echo', args: { text: 'x' } })
    expect(unrouted).toMatchObject({ kind: 'deny', info: { code: 'EXEC_UNAVAILABLE' } })

    await expect(
      runtime.definitions[0]!.execute({ text: 'x' }, { callId: asCallId('c3'), signal: new AbortController().signal } as never),
    ).rejects.toMatchObject({ code: 'EXEC_UNAVAILABLE' })
  })

  it('策略拒绝以结构化工具失败返回；没有挂起通道时审批退化为拒绝', async () => {
    const denied = build({ policy: { authorize: () => ({ decision: 'deny', code: 'CAPABILITY_DISABLED', reason: '能力已禁用' }) } })
    await expect(denied.runtime.decide({ callId: 'c1', name: 'platform.echo', args: {} })).resolves.toMatchObject({
      kind: 'deny',
      reason: '能力已禁用',
      info: { code: 'CAPABILITY_DISABLED' },
    })

    const approval = build({
      policy: { authorize: () => ({ decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason: '需要人工审批', approvalId: 'apr-1' }) },
    })
    const decision = await approval.runtime.decide({ callId: 'c2', name: 'platform.echo', args: {} })
    expect(decision).toMatchObject({ kind: 'deny', info: { code: 'TOOL_APPROVAL_REQUIRED' } })
    expect(decision.kind === 'deny' ? decision.reason : '').toContain('批准后重试')
    expect(approval.runtime.hasPendingApproval('c2')).toBe(false)
  })

  it('审批挂起：ask 决策等人工放行，批准后同一 call 继续执行', async () => {
    const waited: KernelApprovalWait[] = []
    const appr = build({
      policy: {
        authorize: () => ({ decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason: '需要人工审批', approvalId: 'apr-1' }),
        awaitDecision: (input) => {
          waited.push(input)
          return 'approved'
        },
      },
    })

    const decision = await appr.runtime.decide({ callId: 'c2', name: 'platform.echo', args: { text: 'x' } })
    expect(decision).toEqual({ kind: 'ask', reason: '需要人工审批' })
    expect(appr.runtime.hasPendingApproval('c2')).toBe(true)

    const outcome = await appr.runtime.resolveApproval({ callId: 'c2' })
    expect(outcome).toBe('approved')
    expect(waited[0]).toMatchObject({ callId: 'c2', tool: 'platform.echo', approvalId: 'apr-1', sessionId })
    expect(appr.runtime.hasPendingApproval('c2')).toBe(false)

    // 批准后执行同一调用，仍使用受理时缓存的执行端。
    await appr.runtime.definitions[0]!.execute(
      { text: 'x' },
      { callId: asCallId('c2'), signal: new AbortController().signal } as never,
    )
    expect(appr.fake.requests).toHaveLength(1)
  })

  it('审批没有结论（拒绝/取消/未知）时返回 unavailable 语义的结果', async () => {
    const denied = build({
      policy: {
        authorize: () => ({ decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason: '需要审批', approvalId: 'apr-2' }),
        awaitDecision: () => 'denied',
      },
    })
    await denied.runtime.decide({ callId: 'c3', name: 'platform.echo', args: {} })
    await expect(denied.runtime.resolveApproval({ callId: 'c3' })).resolves.toBe('denied')
    // 未知 callId 不会误认领其它审批。
    await expect(denied.runtime.resolveApproval({ callId: 'c-unknown' })).resolves.toBe('unavailable')

    const cancelled = build({
      policy: {
        authorize: () => ({ decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason: '需要审批', approvalId: 'apr-3' }),
        awaitDecision: () => 'cancelled',
      },
    })
    await cancelled.runtime.decide({ callId: 'c4', name: 'platform.echo', args: {} })
    await expect(cancelled.runtime.resolveApproval({ callId: 'c4' })).resolves.toBe('cancelled')
    cancelled.runtime.dispose()
    expect(cancelled.runtime.hasPendingApproval('c4')).toBe(false)
  })

  it('执行端失败携带原始错误码，并记录失败结果', async () => {
    const fake = fakeHost((request) => ({
      callId: request.callId,
      ok: false,
      error: { code: 'EXEC_TIMEOUT', message: 'tool timed out' },
    }))
    const { runtime, records } = build({ host: fake.host })

    await expect(
      runtime.definitions[0]!.execute({ text: 'x' }, { callId: asCallId('c1'), signal: new AbortController().signal } as never),
    ).rejects.toMatchObject({ code: 'EXEC_TIMEOUT' })
    expect(records[0]).toMatchObject({ ok: false, errorCode: 'EXEC_TIMEOUT' })
  })

  it('工具产物只以引用进入结果记录与 tool.result 投影', async () => {
    const ref = {
      id: 'art-1',
      digest: 'a'.repeat(64),
      size: 12,
      mime: 'text/plain',
      name: '报告.txt',
    }
    const artifactHost = fakeHost((request) => ({
      callId: request.callId,
      ok: true,
      output: { artifactId: ref.id },
      artifacts: [ref],
    }))
    const { runtime, records } = build({ host: artifactHost.host })
    await runtime.definitions[0]!.execute(
      { text: 'x' },
      { callId: asCallId('call-art'), signal: new AbortController().signal } as never,
    )
    expect(records[0]?.artifactRefs).toEqual([ref])

    const projected = projectKernelEvent(
      sessionId,
      {
        type: 'tool/result',
        data: { message: { callId: 'call-art', content: [{ type: 'text', text: '{"artifactId":"art-1"}' }] } },
      },
      () => 'platform.echo',
      (callId) => (callId === 'call-art' ? [ref] : undefined),
    )
    expect(projected?.entry?.data).toMatchObject({ artifactRefs: [ref] })
  })

  it('tool/call 的工具名可回填到 tool/result 投影', () => {
    const projected = projectKernelEvent(
      sessionId,
      {
        type: 'tool/result',
        data: {
          message: {
            callId: 'call-9',
            content: [{ type: 'text', text: '{"echoed":"hi"}' }],
            isError: false,
          },
          error: { code: 'EXEC_TIMEOUT' },
        },
      },
      (callId) => (callId === 'call-9' ? 'platform.echo' : undefined),
    )
    expect(projected?.entry?.data).toMatchObject({
      callId: 'call-9',
      tool: 'platform.echo',
      ok: true,
      errorCode: 'EXEC_TIMEOUT',
    })
  })

  it('运行时上下文快照不投影成用户输入', () => {
    const snapshot = projectKernelEvent(sessionId, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: '<system-reminder>Current runtime context.</system-reminder>' }],
        source: { kind: 'runtime-context' },
      },
    })
    expect(snapshot).toBeUndefined()

    const real = projectKernelEvent(sessionId, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } },
    })
    expect(real?.entry?.data).toMatchObject({ role: 'user', text: '你好', source: 'user' })
  })
})
