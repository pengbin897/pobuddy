import { describe, expect, it } from 'vitest'
import {
  applyCommitEvent,
  applyStreamDelta,
  buildItems,
  endsTurn,
  eventSignature,
  mergeEntries,
  streamFromSnapshot,
  thinkingLabel,
  toolStatus,
} from './projection.js'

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

  it('工具调用与结果按 callId 配对，等待结果时如实标注', () => {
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
    expect(toolStatus(tools[1].result).label).toContain('等待执行结果')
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
    expect(items[0]).toMatchObject({ kind: 'notice', level: 'warning', code: 'GATEWAY_UPSTREAM_FAILED', retryable: true })
  })

  it('不可重试的提示不提供重发入口', () => {
    const items = buildItems([
      entry('e1', 1, 'system.notice', { level: 'warning', text: '会话状态已变化', code: 'ATTACH_FORBIDDEN' }),
    ])
    expect(items[0].retryable).toBe(false)
  })

  it('assistant 条目的思考内容进入业务条目，可与正文分别展示', () => {
    const items = buildItems([
      entry('e1', 1, 'assistant.message', { role: 'assistant', text: '结论', reasoning: '推理过程' }),
      entry('e2', 2, 'assistant.message', { role: 'assistant', text: '', reasoning: '只有思考' }),
    ])
    expect(items[0]).toMatchObject({ kind: 'assistant', text: '结论', reasoning: '推理过程' })
    expect(items[1]).toMatchObject({ kind: 'assistant', text: '', reasoning: '只有思考' })
  })
})

describe('实时流增量', () => {
  const start = { sessionId: 'sess-1', attemptId: 'a1', phase: 'start' }

  it('start → delta → end 累积正文与思考内容，结算后保留供提交条目接管', () => {
    const afterStart = applyStreamDelta(null, start)
    expect(afterStart).toEqual({ attemptId: 'a1', text: '', reasoning: '', status: 'streaming' })

    const afterReasoning = applyStreamDelta(afterStart, {
      sessionId: 'sess-1',
      attemptId: 'a1',
      phase: 'delta',
      reasoning: '先',
    })
    const afterText = applyStreamDelta(afterReasoning, { sessionId: 'sess-1', attemptId: 'a1', phase: 'delta', text: '答' })
    expect(afterText).toMatchObject({ text: '答', reasoning: '先', status: 'streaming' })

    const settled = applyStreamDelta(afterText, { sessionId: 'sess-1', attemptId: 'a1', phase: 'end', outcome: 'committed' })
    expect(settled).toMatchObject({ text: '答', reasoning: '先', status: 'settled' })
  })

  it('取消（abandoned）立即丢弃，不伪造输出', () => {
    const live = applyStreamDelta(null, { sessionId: 'sess-1', attemptId: 'a1', phase: 'delta', text: '半句' })
    expect(applyStreamDelta(live, { sessionId: 'sess-1', attemptId: 'a1', phase: 'end', outcome: 'abandoned' })).toBeNull()
  })

  it('attempt 不匹配的迟到增量不污染新一段输出', () => {
    const live = applyStreamDelta(null, start)
    expect(applyStreamDelta(live, { sessionId: 'sess-1', attemptId: 'a0', phase: 'delta', text: '旧' })).toEqual(live)
  })

  it('空 attempt 的帧直接忽略', () => {
    expect(applyStreamDelta(null, { sessionId: 'sess-1', attemptId: '', phase: 'start' })).toBeNull()
  })

  it('welcome 快照复原实时态时保持 streaming', () => {
    expect(streamFromSnapshot({ attemptId: 'a1', text: '前半', reasoning: '想' })).toEqual({
      attemptId: 'a1',
      text: '前半',
      reasoning: '想',
      status: 'streaming',
    })
    expect(streamFromSnapshot(null)).toBeNull()
  })
})

describe('回合收尾判定', () => {
  it('带工具调用的 assistant 消息不结束回合', () => {
    expect(endsTurn(entry('e1', 1, 'assistant.message', { role: 'assistant', text: '', toolCalls: [{ callId: 'c1', tool: 'fs.read' }] }))).toBe(false)
  })

  it('无工具调用的 assistant 消息与系统提示结束回合', () => {
    expect(endsTurn(entry('e1', 1, 'assistant.message', { role: 'assistant', text: '完成' }))).toBe(true)
    expect(endsTurn(entry('e2', 2, 'system.notice', { level: 'warning', text: '失败' }))).toBe(true)
  })

  it('中间条目与空值不结束回合', () => {
    expect(endsTurn(entry('e1', 1, 'user.message', { role: 'user', text: '你好', source: 'user' }))).toBe(false)
    expect(endsTurn(entry('e2', 2, 'tool.result', { callId: 'c1', tool: 'fs.read', ok: true, summary: 'done' }))).toBe(false)
    expect(endsTurn(null)).toBe(false)
  })
})

describe('思考过渡文案', () => {
  it('空流与用户消息之后为思考中', () => {
    expect(thinkingLabel([])).toBe('正在思考…')
    expect(thinkingLabel([{ kind: 'user' }])).toBe('正在思考…')
  })

  it('工具未返回结果时展示工具名，返回后转为整理结果', () => {
    expect(thinkingLabel([{ kind: 'tool', tool: 'fs.read', result: null }])).toBe('正在处理工具调用 · fs.read')
    expect(thinkingLabel([{ kind: 'tool', tool: 'fs.read', result: {} }])).toBe('正在整理工具结果…')
  })

  it('已输出一段 assistant 内容后继续思考', () => {
    expect(thinkingLabel([{ kind: 'assistant' }])).toBe('正在继续思考…')
  })

  it('忽略未知条目，回退到最近一个业务条目', () => {
    expect(thinkingLabel([{ kind: 'tool', tool: 'bash', result: {} }, { kind: 'unknown' }])).toBe('正在整理工具结果…')
  })
})
