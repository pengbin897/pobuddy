import { describe, expect, it } from 'vitest'
import { applyCommitEvent, buildItems, eventSignature, mergeEntries, toolStatus } from './projection.js'

function entry(id, seq, type, data) {
  return { id, sessionId: 'sess-1', seq, type, at: '2026-01-01T00:00:00.000Z', data }
}

describe('提交事件投影', () => {
  it('同一 seq 的 entries 与 document 都要应用，签名可区分', () => {
    const session = {
      id: 'sess-1',
      entries: [],
      summary: { status: 'idle', usage: { inputTokens: 0, outputTokens: 0, requests: 0 } },
      document: null,
      headSeq: 0,
      cursor: 0,
    }
    const entriesEvent = {
      kind: 'entries',
      sessionId: 'sess-1',
      seq: 2,
      entries: [entry('e1', 2, 'user.message', { role: 'user', text: '你好', source: 'user' })],
    }
    const documentEvent = {
      kind: 'document',
      sessionId: 'sess-1',
      seq: 2,
      document: { version: 3, status: 'active', agent: { model: 'm1' }, usage: { inputTokens: 5, outputTokens: 2, requests: 1 }, updatedAt: '2026-01-01T00:00:01.000Z' },
    }
    expect(eventSignature(entriesEvent)).not.toBe(eventSignature(documentEvent))

    const afterEntries = applyCommitEvent(session, entriesEvent)
    const afterDocument = applyCommitEvent(afterEntries, documentEvent)
    expect(afterDocument.entries).toHaveLength(1)
    expect(afterDocument.summary.usage).toEqual({ inputTokens: 5, outputTokens: 2, requests: 1 })
    expect(afterDocument.cursor).toBe(2)
  })

  it('按 entry id 去重并按 seq 稳定排序', () => {
    const first = entry('b', 2, 'assistant.message', { role: 'assistant', text: '二' })
    const second = entry('a', 1, 'user.message', { role: 'user', text: '一', source: 'user' })
    const merged = mergeEntries([second], [first, second])
    expect(merged.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('工具调用与结果按 callId 配对，未执行时如实标注', () => {
    const entries = [
      entry('e1', 1, 'user.message', { role: 'user', text: '读文件', source: 'user' }),
      entry('e2', 2, 'assistant.message', {
        role: 'assistant',
        text: '',
        toolCalls: [
          { callId: 'c1', tool: 'fs.read' },
          { callId: 'c2', tool: 'bash' },
        ],
      }),
      entry('e3', 3, 'tool.result', { callId: 'c1', tool: 'fs.read', ok: true, summary: 'done' }),
    ]
    const items = buildItems(entries)
    const tools = items.filter((item) => item.kind === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0].tool).toBe('fs.read')
    expect(toolStatus(tools[0].result).tone).toBe('ok')
    expect(tools[1].tool).toBe('bash')
    expect(toolStatus(tools[1].result).tone).toBe('pending')
    expect(toolStatus(tools[1].result).label).toContain('未执行')
  })

  it('未知条目降级为通用条目，不丢失', () => {
    const items = buildItems([entry('e9', 9, 'future.event', { payload: 1 })])
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('unknown')
    expect(items[0].type).toBe('future.event')
  })

  it('系统提示保留规范化错误码', () => {
    const items = buildItems([
      entry('e1', 1, 'system.notice', { level: 'warning', text: '模型服务暂不可用', code: 'GATEWAY_UPSTREAM_FAILED', retryable: true }),
    ])
    expect(items[0]).toMatchObject({ kind: 'notice', level: 'warning', code: 'GATEWAY_UPSTREAM_FAILED' })
  })
})
