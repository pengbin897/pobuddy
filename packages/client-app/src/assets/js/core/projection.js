/** 提交事件投影：相同 seq 可同时包含 entries/document/task，去重键必须区分种类。 */

export function eventSignature(event) {
  if (event === null || typeof event !== 'object') return null
  const seq = Number(event.seq ?? 0)
  if (event.kind === 'entries') {
    const ids = Array.isArray(event.entries) ? event.entries.map((entry) => String(entry.id)).join(',') : ''
    return `entries:${seq}:${ids}`
  }
  if (event.kind === 'document') {
    return `document:${seq}:${String(event.document?.version ?? '')}`
  }
  if (event.kind === 'task') {
    return `task:${seq}:${String(event.task?.id ?? '')}`
  }
  return `${String(event.kind)}:${seq}`
}

/** 按 entry id 去重、按 seq 稳定排序；同一提交内的多条 entry 保留到达顺序。 */
export function mergeEntries(existing, incoming) {
  const seen = new Set(existing.map((entry) => String(entry.id)))
  const merged = [...existing]
  for (const entry of incoming) {
    const id = String(entry.id)
    if (seen.has(id)) continue
    seen.add(id)
    merged.push(entry)
  }
  return merged.sort((left, right) => Number(left.seq) - Number(right.seq))
}

export function applyCommitEvent(session, event) {
  if (session === null || event === null || typeof event !== 'object') return session
  if (event.sessionId !== session.id) return session
  const seq = Number(event.seq ?? 0)
  if (event.kind === 'entries' && Array.isArray(event.entries)) {
    return {
      ...session,
      entries: mergeEntries(session.entries ?? [], event.entries),
      cursor: Math.max(Number(session.cursor ?? 0), seq),
    }
  }
  if (event.kind === 'document' && event.document !== null && typeof event.document === 'object') {
    const document = event.document
    const summary = session.summary === null ? null : applyDocument(session.summary, document)
    return {
      ...session,
      document,
      summary,
      headSeq: Math.max(Number(session.headSeq ?? 0), seq),
      cursor: Math.max(Number(session.cursor ?? 0), seq),
    }
  }
  if (event.kind === 'task') {
    return { ...session, cursor: Math.max(Number(session.cursor ?? 0), seq) }
  }
  return session
}

function applyDocument(summary, document) {
  const usage = document.usage
  return {
    ...summary,
    modelId: typeof document.agent?.model === 'string' ? document.agent.model : summary.modelId,
    usage:
      usage !== null && typeof usage === 'object'
        ? {
            inputTokens: Number(usage.inputTokens ?? summary.usage?.inputTokens ?? 0),
            outputTokens: Number(usage.outputTokens ?? summary.usage?.outputTokens ?? 0),
            requests: Number(usage.requests ?? summary.usage?.requests ?? 0),
          }
        : summary.usage,
    updatedAt: typeof document.updatedAt === 'string' ? document.updatedAt : summary.updatedAt,
    status:
      document.status === 'archived'
        ? 'archived'
        : summary.status === 'archived' && document.status === 'active'
          ? 'idle'
          : summary.status,
  }
}

/**
 * 业务条目：user/assistant 消息、工具卡片、系统提示、reset/handoff、未知条目。
 * 工具卡片把 assistant.toolCalls 与后续 tool.result 按 callId 配对。
 */
export function buildItems(entries) {
  const results = new Map()
  for (const entry of entries) {
    if (entry.type === 'tool.result') results.set(String(entry.data?.callId ?? ''), entry)
  }
  const used = new Set()
  const items = []
  for (const entry of entries) {
    const data = entry.data !== null && typeof entry.data === 'object' ? entry.data : {}
    if (entry.type === 'user.message') {
      items.push({
        kind: 'user',
        entry,
        text: String(data.text ?? ''),
        source: data.source === 'system' ? 'system' : 'user',
        attachments: Array.isArray(data.attachments) ? data.attachments : [],
        context: typeof data.context === 'string' ? data.context : '',
      })
      continue
    }
    if (entry.type === 'assistant.message') {
      const text = String(data.text ?? '')
      const reasoning = String(data.reasoning ?? '')
      if (text.trim().length > 0 || reasoning.trim().length > 0) {
        items.push({ kind: 'assistant', entry, text, reasoning })
      }
      const calls = Array.isArray(data.toolCalls) ? data.toolCalls : []
      for (const call of calls) {
        const callId = String(call?.callId ?? '')
        used.add(callId)
        items.push({ kind: 'tool', entry, callId, tool: String(call?.tool ?? 'tool'), result: results.get(callId) ?? null })
      }
      continue
    }
    if (entry.type === 'tool.result') {
      const callId = String(data.callId ?? '')
      if (used.has(callId)) continue
      items.push({ kind: 'tool', entry, callId, tool: String(data.tool ?? 'tool'), result: entry })
      continue
    }
    if (entry.type === 'system.notice') {
      items.push({
        kind: 'notice',
        entry,
        level: data.level === 'warning' ? 'warning' : 'info',
        text: String(data.text ?? ''),
        code: typeof data.code === 'string' ? data.code : null,
        retryable: data.retryable === true,
      })
      continue
    }
    if (entry.type === 'session.reset') {
      items.push({ kind: 'reset', entry, reason: typeof data.reason === 'string' ? data.reason : null })
      continue
    }
    if (entry.type === 'session.handoff') {
      items.push({
        kind: 'handoff',
        entry,
        from: String(data.from ?? ''),
        to: String(data.to ?? ''),
        summary: String(data.summary ?? ''),
      })
      continue
    }
    items.push({ kind: 'unknown', entry, type: String(entry.type ?? 'unknown') })
  }
  return items
}

/**
 * 实时流增量投影（未提交内容，纯函数便于单测）。
 *
 * - `start` 换 attempt：重置缓冲；相同 attempt 的重复 start 幂等；
 * - `delta` 追加正文与思考内容；attempt 不匹配的迟到增量直接丢弃；
 * - `end` + `committed`：保留内容并标记 settled，等提交条目到达后由调用方清除；
 * - `end` + `abandoned`（取消/失败）：立即丢弃，不伪造输出。
 */
export function applyStreamDelta(live, delta) {
  if (delta === null || typeof delta !== 'object') return live
  const attemptId = String(delta.attemptId ?? '')
  if (attemptId.length === 0) return live
  const sameAttempt = live !== null && live !== undefined && live.attemptId === attemptId
  if (delta.phase === 'start') {
    return sameAttempt ? live : { attemptId, text: '', reasoning: '', status: 'streaming' }
  }
  // 已有输出时拒绝其他 attempt 的增量：同一连接内 start 必先于 delta，
  // 这类帧只可能是上一段输出的迟到数据，混进来会污染当前气泡。
  if (live !== null && live !== undefined && !sameAttempt) return live
  const base = sameAttempt ? live : { attemptId, text: '', reasoning: '', status: 'streaming' }
  if (delta.phase === 'delta') {
    const text = typeof delta.text === 'string' ? delta.text : ''
    const reasoning = typeof delta.reasoning === 'string' ? delta.reasoning : ''
    if (text.length === 0 && reasoning.length === 0) return base
    return { ...base, status: 'streaming', text: base.text + text, reasoning: base.reasoning + reasoning }
  }
  if (delta.phase === 'end') {
    if (delta.outcome === 'abandoned') return null
    return base.text.length === 0 && base.reasoning.length === 0 ? null : { ...base, status: 'settled' }
  }
  return base
}

/** welcome 下发的流式快照 → 本地实时态；无快照表示当前没有进行中的输出。 */
export function streamFromSnapshot(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return null
  const attemptId = String(snapshot.attemptId ?? '')
  if (attemptId.length === 0) return null
  return {
    attemptId,
    text: String(snapshot.text ?? ''),
    reasoning: String(snapshot.reasoning ?? ''),
    status: 'streaming',
  }
}

/** 工具卡片状态：没有结果时表示仍在执行或等待审批，不伪造成功。 */
export function toolStatus(result) {
  if (result === null) return { tone: 'pending', label: '已请求 · 等待执行结果' }
  if (result.data?.ok === true) return { tone: 'ok', label: '成功' }
  return { tone: 'failed', label: `失败${typeof result.data?.errorCode === 'string' ? `（${result.data.errorCode}）` : ''}` }
}

/**
 * 一轮是否已结束：无工具调用的 assistant 消息与系统提示是收尾条目；
 * 带工具调用的 assistant 消息只是中间步骤，回合仍在继续。
 */
export function endsTurn(entry) {
  if (entry === null || typeof entry !== 'object') return false
  if (entry.type === 'system.notice') return true
  if (entry.type !== 'assistant.message') return false
  const calls = entry.data?.toolCalls
  return !Array.isArray(calls) || calls.length === 0
}

/** 等待输出时的过渡文案：只依据已提交条目描述当前阶段，不推断模型内部状态。 */
export function thinkingLabel(items) {
  let last = null
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].kind !== 'unknown') {
      last = items[index]
      break
    }
  }
  if (last === null) return '正在思考…'
  if (last.kind === 'tool') {
    return last.result === null ? `正在处理工具调用 · ${last.tool}` : '正在整理工具结果…'
  }
  if (last.kind === 'assistant') return '正在继续思考…'
  return '正在思考…'
}
