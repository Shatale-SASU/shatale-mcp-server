import { describe, it, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * POST /v1/purchases answers 422 personal_spending_unavailable while spending for personal accounts is switched
 * off — on every purchase of a private person. Until this code was forwarded the agent received the generic
 * envelope: «API request failed (HTTP 422)… Check your API key and request parameters, then retry.» It learned
 * neither that nothing was charged nor that a retry cannot succeed, and was told to retry.
 *
 * Driven through the real request_purchase tool, so what is checked is what the agent receives.
 */

// The API's own words for this code (its `error` and `suggested_fix`), byte for byte.
const API_ERROR = "Spending for personal accounts isn't switched on yet, so this purchase wasn't made. Nothing was charged."
const API_FIX = "Don't retry: this account can't spend yet. Tell the person their purchase wasn't made and nothing was charged."

afterEach(() => vi.unstubAllGlobals())

async function requestPurchaseAgainst(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fn)
  const tools = createPurchaseTools(new ShataleClient('https://api.example.test', 'sk_live_test'), { isSandbox: false })
  const r = await tools.handlers.request_purchase({
    publisher_user_id: 'u1',
    agent_id: 'agt_1',
    merchant: 'shop.example',
    amount: 12,
    currency: 'EUR',
    description: 'a purchase',
  } as Record<string, unknown>)
  expect(fn).toHaveBeenCalled()
  return r as { isError?: boolean; content: Array<{ text?: string }> }
}

describe('a switched-off personal account reaches the agent by its own code', () => {
  it("personal_spending_unavailable: the API's words, «don't retry», and an error result", async () => {
    const r = await requestPurchaseAgainst(422, {
      error: API_ERROR,
      code: 'personal_spending_unavailable',
      suggested_fix: API_FIX,
      request_id: 'req_1',
    })
    expect(r.isError).toBe(true)
    const text = r.content[0]?.text ?? ''
    const e = (JSON.parse(text) as { error: { code: string; message: string; suggested_fix: string; request_id?: string } }).error
    expect(e.code).toBe('personal_spending_unavailable')
    expect(e.message).toBe(API_ERROR)
    expect(e.suggested_fix).toBe(API_FIX)
    expect(e.request_id).toBe('req_1')
    // Not the generic envelope this code used to fall into.
    expect(text).not.toContain('API request failed')
    expect(text).not.toMatch(/then retry/i)
  })

  it('control: an unforwarded 422 code still gets the generic envelope', async () => {
    const r = await requestPurchaseAgainst(422, { error: 'something else', code: 'not_a_forwarded_code', request_id: 'req_2' })
    const e = (JSON.parse(r.content[0]?.text ?? '') as { error: { code: string; message: string } }).error
    expect(e.code).toBe('api_error')
    expect(e.message).toContain('API request failed (HTTP 422)')
  })
})
