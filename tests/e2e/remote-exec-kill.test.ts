import { describe, expect, it } from 'vitest'
import { asCallId, asSessionId } from '@pobuddy/protocol'
import { InProcessExecHost, WsRemoteExecHost } from '@pobuddy/exec-host'
import { startDumbWorker } from '@pobuddy/test-support'

/**
 * 任务 0.2：最小 WebSocket 执行端。
 * 内核侧只依赖 ExecHost 抽象，执行端被杀必须得到**结构化错误**而不是异常或悬挂。
 */
describe('0.2 ExecHost 远程执行端', () => {
  const sessionId = asSessionId('sess-exec')

  it('进程内执行端：未注册工具结构化失败', async () => {
    const host = new InProcessExecHost({ handlers: { echo: async (request) => ({ output: request.args }) } })
    const ok = await host.invoke({ callId: asCallId('c1'), tool: 'echo', args: { a: 1 }, sessionId }, new AbortController().signal)
    expect(ok).toMatchObject({ ok: true, output: { a: 1 } })

    const missing = await host.invoke(
      { callId: asCallId('c2'), tool: 'nope', args: {}, sessionId },
      new AbortController().signal,
    )
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe('EXEC_UNAVAILABLE')
  })

  it('远程执行端：正常调用、callId 幂等、被杀后结构化失败', async () => {
    const worker = await startDumbWorker({ tools: { echo: async (args) => ({ echoed: args }) } })
    const host = new WsRemoteExecHost({ url: worker.url })
    try {
      const first = await host.invoke(
        { callId: asCallId('call-1'), tool: 'echo', args: { text: 'hello' }, sessionId },
        new AbortController().signal,
      )
      expect(first).toMatchObject({ ok: true, output: { echoed: { text: 'hello' } } })

      // 同一 callId 重发：worker 返回缓存结果，不重复执行（网络重试安全）。
      const retry = await host.invoke(
        { callId: asCallId('call-1'), tool: 'echo', args: { text: 'hello' }, sessionId },
        new AbortController().signal,
      )
      expect(retry).toMatchObject({ ok: true, output: { echoed: { text: 'hello' } } })
      expect(worker.invocations.get('call-1')).toBe(1)

      // kill 执行端：在途之后的调用必须是结构化失败。
      await worker.close()
      const afterKill = await host.invoke(
        { callId: asCallId('call-2'), tool: 'echo', args: { text: 'after' }, sessionId },
        new AbortController().signal,
      )
      expect(afterKill.ok).toBe(false)
      expect(afterKill.error?.code).toBe('EXEC_UNAVAILABLE')
    } finally {
      host.close('test finished')
    }
  })

  it('远程执行端：取消在途调用返回 EXEC_CANCELLED', async () => {
    const worker = await startDumbWorker({
      tools: { slow: async () => new Promise<Record<string, never>>((resolve) => setTimeout(() => resolve({}), 5_000)) },
    })
    const host = new WsRemoteExecHost({ url: worker.url })
    try {
      const controller = new AbortController()
      const pending = host.invoke(
        { callId: asCallId('slow-1'), tool: 'slow', args: {}, sessionId },
        controller.signal,
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      const startedAt = Date.now()
      controller.abort()
      const result = await pending
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('EXEC_CANCELLED')
      expect(Date.now() - startedAt).toBeLessThan(1_000)
    } finally {
      host.close('test finished')
      await worker.close()
    }
  })
})
