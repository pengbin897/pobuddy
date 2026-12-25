import { describe, expect, it } from 'vitest'
import { AttachClient } from './attach.js'

class FakeSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    FakeSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  receive(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  send(raw) {
    this.sent.push(JSON.parse(raw))
  }

  close() {
    this.readyState = 3
  }

  serverClose() {
    this.readyState = 3
    this.onclose?.({ code: 1006 })
  }
}

function createTimers() {
  const timeouts = []
  const intervals = []
  return {
    timeouts,
    intervals,
    setTimeout(fn, ms) {
      const item = { fn, ms, cleared: false }
      timeouts.push(item)
      return item
    },
    clearTimeout(item) {
      if (item !== null && item !== undefined) item.cleared = true
    },
    setInterval(fn, ms) {
      const item = { fn, ms, cleared: false }
      intervals.push(item)
      return item
    },
    clearInterval(item) {
      if (item !== null && item !== undefined) item.cleared = true
    },
  }
}

function entry(id, seq) {
  return { id, sessionId: 's1', seq, type: 'user.message', at: '2026-01-01T00:00:00.000Z', data: { text: id } }
}

function makeClient(overrides = {}) {
  FakeSocket.instances = []
  const timers = createTimers()
  const events = []
  const states = []
  const errors = []
  const resyncs = []
  const streams = []
  const client = new AttachClient({
    url: 'ws://localhost/attach',
    sessionId: 's1',
    memberId: 'u1',
    cursor: 3,
    WebSocketImpl: FakeSocket,
    timers,
    onState: (state) => states.push(state),
    onWelcome: () => undefined,
    onEvent: (event, meta) => events.push({ event, meta }),
    onStream: (delta) => streams.push(delta),
    onError: (error) => errors.push(error),
    onResync: (info) => resyncs.push(info),
    onAck: () => undefined,
    ...overrides,
  })
  return { client, timers, events, states, errors, resyncs, streams }
}

describe('Attach 客户端状态机', () => {
  it('hello 携带 cursor 与 memberId，welcome 后按签名去重', () => {
    const { client, events } = makeClient()
    client.start()
    const socket = FakeSocket.instances[0]
    socket.open()
    expect(socket.sent[0]).toEqual({ type: 'hello', sessionId: 's1', cursor: 3, memberId: 'u1' })
    expect(client.state).toBe('open')

    const backlog = { kind: 'entries', sessionId: 's1', seq: 4, entries: [entry('e4', 4)] }
    socket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 4,
      fromSeq: 4,
      epoch: 7,
      readOnly: false,
      backlog: [backlog],
    })
    expect(events).toHaveLength(1)
    expect(events[0].meta.replay).toBe(true)
    expect(client.cursor).toBe(4)

    socket.receive({ type: 'event', seq: 4, event: backlog })
    expect(events).toHaveLength(1)

    socket.receive({
      type: 'event',
      seq: 5,
      event: { kind: 'entries', sessionId: 's1', seq: 5, entries: [entry('e5', 5)] },
    })
    expect(events).toHaveLength(2)
    expect(client.cursor).toBe(5)
    client.stop()
  })

  it('提交等待 ack；welcome 前的提交排队；只读时直接拒绝', async () => {
    const { client } = makeClient()
    client.start()
    const socket = FakeSocket.instances[0]
    socket.open()
    const pending = client.submit('hello')
    // hello 的订阅建立是异步的：welcome 之前不发送业务帧，避免被服务端判为坏帧。
    expect(socket.sent.some((item) => item.type === 'submit')).toBe(false)
    socket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 0,
      fromSeq: 0,
      epoch: 1,
      readOnly: false,
      backlog: [],
    })
    const frame = socket.sent.find((item) => item.type === 'submit')
    expect(frame.input.text).toBe('hello')
    socket.receive({ type: 'submission_ack', submissionId: frame.submissionId, seq: 6 })
    await expect(pending).resolves.toMatchObject({ type: 'submission_ack' })
    client.stop()

    const readonly = makeClient()
    readonly.client.start()
    const roSocket = FakeSocket.instances[0]
    roSocket.open()
    roSocket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 0,
      fromSeq: 0,
      epoch: 1,
      readOnly: true,
      readOnlyReason: '已归档，恢复后可继续',
      backlog: [],
    })
    await expect(readonly.client.submit('hi')).rejects.toMatchObject({ code: 'ADMIN_READ_ONLY' })
    readonly.client.stop()
  })

  it('流式增量交给渲染层，不推进游标也不参与事件去重', () => {
    const { client, events, streams } = makeClient()
    client.start()
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 3,
      fromSeq: 3,
      epoch: 1,
      readOnly: false,
      backlog: [],
      stream: { attemptId: 'a1', text: '前半', reasoning: '想' },
    })
    const cursor = client.cursor
    socket.receive({ type: 'stream', delta: { sessionId: 's1', attemptId: 'a1', phase: 'delta', text: '后半' } })
    // 其他会话的增量不进入本会话。
    socket.receive({ type: 'stream', delta: { sessionId: 's2', attemptId: 'a9', phase: 'delta', text: '别的会话' } })

    expect(streams).toEqual([{ sessionId: 's1', attemptId: 'a1', phase: 'delta', text: '后半' }])
    expect(events).toHaveLength(0)
    expect(client.cursor).toBe(cursor)
    client.stop()
  })

  it('鉴权错误进入终结状态，不自动重连', () => {
    const { client, timers, errors } = makeClient()
    client.start()
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({
      type: 'error',
      error: { code: 'ADMIN_UNAUTHORIZED', message: 'member identity is required', retryable: false },
    })
    expect(errors).toHaveLength(1)
    expect(client.state).toBe('closed')
    expect(timers.timeouts).toHaveLength(0)
    client.stop()
  })

  it('网络断开按 1s→2s 退避重连，隐藏时暂停', () => {
    const { client, timers, states } = makeClient()
    client.start()
    const first = FakeSocket.instances[0]
    first.open()
    first.serverClose()
    expect(states).toContain('reconnecting')
    expect(timers.timeouts[0].ms).toBe(1000)
    timers.timeouts[0].fn()
    const second = FakeSocket.instances[1]
    second.serverClose()
    expect(timers.timeouts[1].ms).toBe(2000)

    timers.timeouts[1].fn()
    const third = FakeSocket.instances[2]
    third.open()
    client.setVisible(false)
    third.serverClose()
    expect(timers.timeouts).toHaveLength(2)
    client.setVisible(true)
    expect(FakeSocket.instances).toHaveLength(4)
    client.stop()
  })

  it('窗口缺口与 epoch 变化都触发 resync 通知', () => {
    const { client, resyncs } = makeClient()
    client.start()
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({ type: 'resync_required', fromSeq: 2 })
    socket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 8,
      fromSeq: 2,
      epoch: 7,
      readOnly: false,
      backlog: [],
    })
    expect(resyncs[0]).toMatchObject({ reason: 'window', fromSeq: 2 })
    socket.receive({
      type: 'welcome',
      sessionId: 's1',
      role: 'editor',
      headSeq: 9,
      fromSeq: 9,
      epoch: 8,
      readOnly: false,
      backlog: [],
    })
    expect(resyncs[resyncs.length - 1]).toMatchObject({ reason: 'epoch' })
    client.stop()
  })
})
