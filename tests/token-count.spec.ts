/**
 * token-count 断言：vendored 计数件的「不可用即显式拒绝 / 同身份才求和」两条契约。
 *
 * 回搬件（src/token-count.ts）不允许改一行，所以这里的断言只钉公开函数的行为：
 * 1. 不可用结果必须带 reason，空 reason 直接抛 TypeError；
 * 2. 求和只在「每个字段都是 exact 且 tokenizer 身份一致」时发生，否则显式 unavailable；
 * 3. 空字段列表按一个空串计数（不跳过），越界/非安全整数不返回半个结果。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  countExactCanonicalTextFields,
  unavailableTokenCount,
  type ExactTokenizerTokenCount,
  type TokenCount,
} from '../src/token-count.ts'

const IDENTITY = { tokenizerId: 'deepseek-v4-flash', tokenizerRevision: '2026-10-19' } as const

function exact(tokens: number, identity: { tokenizerId: string; tokenizerRevision: string } = IDENTITY): ExactTokenizerTokenCount {
  return Object.freeze({ kind: 'exact-tokenizer', tokens, ...identity })
}

describe('unavailableTokenCount', () => {
  it('拒绝空 reason，并把原因原样冻结进结果', () => {
    expect(() => unavailableTokenCount('')).toThrow(TypeError)
    const result = unavailableTokenCount('tokenizer artifact missing')
    expect(result).toEqual({ kind: 'unavailable', reason: 'tokenizer artifact missing' })
    expect(Object.isFrozen(result)).toBe(true)
  })
})

describe('countExactCanonicalTextFields', () => {
  it('身份一致时把各字段的 tokens 相加并保留身份', () => {
    const counter = vi.fn((text: string) => exact(text.length * 3))
    const result = countExactCanonicalTextFields(['ab', 'cdef'], counter, 'messages[0].content')
    expect(result).toEqual({
      kind: 'exact-tokenizer',
      tokens: 18,
      tokenizerId: IDENTITY.tokenizerId,
      tokenizerRevision: IDENTITY.tokenizerRevision,
    })
    expect(counter).toHaveBeenCalledTimes(2)
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('空字段列表按一个空串计数，不跳过也不编数', () => {
    const counter = vi.fn(() => exact(0))
    const result = countExactCanonicalTextFields([], counter, 'empty')
    expect(counter).toHaveBeenCalledWith('')
    expect(result.kind).toBe('exact-tokenizer')
    expect((result as ExactTokenizerTokenCount).tokens).toBe(0)
  })

  it('任一字段不可用时整体显式拒绝，并带上 subject 与原因', () => {
    const counter = (text: string): TokenCount =>
      text === 'bad' ? unavailableTokenCount('bundle refused this value') : exact(2)
    const result = countExactCanonicalTextFields(['ok', 'bad'], counter, 'request.messages')
    expect(result.kind).toBe('unavailable')
    expect((result as { reason: string }).reason).toContain('request.messages')
    expect((result as { reason: string }).reason).toContain('bundle refused this value')
  })

  it('估算值不能冒充精确计数', () => {
    const estimate: TokenCount = {
      kind: 'tokenizer-estimate',
      tokens: 4,
      upperBoundTokens: 9,
      estimatorId: 'char/4',
      estimatorRevision: '1',
    }
    const result = countExactCanonicalTextFields(['x'], () => estimate, 'tools')
    expect(result.kind).toBe('unavailable')
    expect((result as { reason: string }).reason).toContain('exact tokenizer count')
  })

  it('同一次测量里 tokenizer 身份变化即拒绝', () => {
    let call = 0
    const counter = (): ExactTokenizerTokenCount =>
      call++ === 0 ? exact(1) : exact(1, { tokenizerId: 'deepseek-v4-pro', tokenizerRevision: '2026-10-19' })
    const result = countExactCanonicalTextFields(['a', 'b'], counter, 'summary')
    expect(result.kind).toBe('unavailable')
    expect((result as { reason: string }).reason).toContain('identity changed')
  })

  it('token 总和越出安全整数范围时拒绝，而不是返回半个结果', () => {
    let call = 0
    const counter = (): ExactTokenizerTokenCount => (call++ === 0 ? exact(Number.MAX_SAFE_INTEGER) : exact(1))
    const result = countExactCanonicalTextFields(['a', 'b'], counter, 'huge')
    expect(result.kind).toBe('unavailable')
    expect((result as { reason: string }).reason).toContain('safe integer range')
  })

  it('缺 subject 是调用方错误，直接抛 TypeError', () => {
    expect(() => countExactCanonicalTextFields(['a'], () => exact(1), '')).toThrow(TypeError)
    expect(() => countExactCanonicalTextFields(['a'], () => exact(1), '')).toThrow(/subject/)
  })
})
