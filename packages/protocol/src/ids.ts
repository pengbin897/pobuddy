/**
 * 品牌化标识符。品牌只存在于类型层，运行期就是普通字符串/数字，
 * 因此可以直接落库与上线，不需要编解码。
 */

declare const brandSymbol: unique symbol

export type Brand<T, B extends string> = T & { readonly [brandSymbol]: B }

export type SessionId = Brand<string, 'SessionId'>
export type EntryId = Brand<string, 'EntryId'>
export type TaskId = Brand<string, 'TaskId'>
export type CallId = Brand<string, 'CallId'>
export type SubmissionId = Brand<string, 'SubmissionId'>
export type ClientId = Brand<string, 'ClientId'>
export type UserId = Brand<string, 'UserId'>
export type WriterId = Brand<string, 'WriterId'>

/** 提交序号：会话内单调递增，1 起。0 表示"尚无任何提交"。 */
export type Seq = Brand<number, 'Seq'>

/** 单写者纪元：每完成一次接管 +1，旧纪元的写入必须被拒绝。 */
export type Epoch = Brand<number, 'Epoch'>

export const asSessionId = (value: string): SessionId => value as SessionId
export const asEntryId = (value: string): EntryId => value as EntryId
export const asTaskId = (value: string): TaskId => value as TaskId
export const asCallId = (value: string): CallId => value as CallId
export const asSubmissionId = (value: string): SubmissionId => value as SubmissionId
export const asClientId = (value: string): ClientId => value as ClientId
export const asUserId = (value: string): UserId => value as UserId
export const asWriterId = (value: string): WriterId => value as WriterId
export const asSeq = (value: number): Seq => value as Seq
export const asEpoch = (value: number): Epoch => value as Epoch

/** 尚未提交时的序号游标；读取 `sinceSeq = NO_SEQ` 表示"从头读"。 */
export const NO_SEQ = 0 as Seq
