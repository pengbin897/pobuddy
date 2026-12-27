import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { postJson, type TestPlatform } from './helpers.ts'

export const OFFICE_OWNER = 'u-chen'
export const OFFICE_TOOLS = [
  'office.begin',
  'office.write',
  'office.validate',
  'office.render',
  'office.inspect',
  'office.list',
  'office.revise',
]

export interface ToolResult {
  readonly tool: string
  readonly ok: boolean
  readonly summary: string
  readonly errorCode?: string
  readonly artifactRefs?: readonly { id: string; digest: string; size: number; name: string; mime: string }[]
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function appJson(test: TestPlatform, path: string, member = OFFICE_OWNER): Promise<any> {
  const response = await fetch(`${test.platform.url}${path}`, { headers: { 'x-pobuddy-user': member } })
  return response.json()
}

export async function toolResults(test: TestPlatform, sessionId: string, member = OFFICE_OWNER): Promise<ToolResult[]> {
  const page = await appJson(test, `/app/api/sessions/${sessionId}/entries?limit=200`, member)
  const entries = Array.isArray(page.entries) ? page.entries : []
  return entries
    .filter((entry: any) => entry.type === 'tool.result')
    .map((entry: any) => ({
      tool: entry.data.tool,
      ok: entry.data.ok,
      summary: String(entry.data.summary ?? ''),
      ...(entry.data.errorCode === undefined ? {} : { errorCode: entry.data.errorCode }),
      ...(Array.isArray(entry.data.artifactRefs) ? { artifactRefs: entry.data.artifactRefs } : {}),
    }))
}

export async function waitForResults(
  test: TestPlatform,
  sessionId: string,
  count: number,
  member = OFFICE_OWNER,
  timeoutMs = 15_000,
): Promise<ToolResult[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const results = await toolResults(test, sessionId, member)
    if (results.length >= count) return results
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not produce ${count} tool results in ${timeoutMs}ms`)
}

export function summaryOf(result: ToolResult | undefined): any {
  if (result === undefined) return undefined
  try {
    return JSON.parse(result.summary)
  } catch {
    return undefined
  }
}

export async function submitTurn(
  test: TestPlatform,
  sessionId: string,
  turns: unknown[],
  turn: { toolCalls: readonly { id: string; name: string; arguments: Record<string, unknown> }[] },
  expectedResults: number,
  member = OFFICE_OWNER,
): Promise<ToolResult[]> {
  turns.push(turn, { text: '完成' })
  const submitted = await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '继续' })
  if (submitted.status !== 200 && submitted.status !== 202) {
    throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.json)}`)
  }
  return waitForResults(test, sessionId, expectedResults, member)
}

export async function createOfficeSession(test: TestPlatform, owner = OFFICE_OWNER): Promise<string> {
  const created = await postJson(test.platform.url, '/sessions', {
    owner,
    model: 'test-model',
    cwd: '/tmp',
    tools: OFFICE_TOOLS,
  })
  if (created.status !== 201) throw new Error(`session create failed: ${created.status} ${JSON.stringify(created.json)}`)
  return created.json.sessionId as string
}

/** 读取一个 zip 条目的解压内容；测试用于比对未修改页面/检查 chart 部件。 */
export function unzipEntry(bytes: Uint8Array, path: string): Buffer {
  const buffer = Buffer.from(bytes)
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8')
    const dataStart = offset + 30 + nameLength + extraLength
    const data = buffer.subarray(dataStart, dataStart + compressedSize)
    offset = dataStart + compressedSize
    if (name !== path) continue
    if (method === 0) return Buffer.from(data)
    if (method === 8) return inflateRawSync(data)
    throw new Error(`unsupported compression method ${method}`)
  }
  throw new Error(`zip entry not found: ${path}`)
}
