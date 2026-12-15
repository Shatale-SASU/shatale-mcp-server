import { describe, it, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * SHAT-9239 — a cancel refused because money for the purchase is already moving reaches the agent by its own code.
 *
 * DELETE /v1/purchases/{id} answers 409 when the card may already have been charged, or the shop was already paid:
 * releasing the purchase would strand money in flight. Until this code was forwarded the agent received the generic
 * envelope — «API request failed (HTTP 409)… Check your API key and request parameters, then retry.» — and retried a
 * cancel that meets the same refusal every time (measured on a live agent, 14.12.2026).
 *
 * Driven through the real cancel_purchase tool, so what is checked is what the agent receives. Both sentences the API
 * writes for this refusal travel under person_message, byte for byte.
 */

// The suggested_fix for this code, verbatim (product copy, SHAT-9239).
const FIX =
  "Do not retry the cancel. Money for this purchase is already moving, so it can't be cancelled now. " +
  'Tell the person what Shatale said; they can follow the purchase in the Shatale app.'
// The API's two sentences for this refusal (shatale-api, api/v1/purchases.go), byte for byte.
const MAY_HAVE_SPENT = 'cannot cancel: the card may already have spent; finalization will complete the capture'
const SHOP_PAID_FROM_THE_POOL =
  'This purchase is already complete and was paid from the pool; it cannot be cancelled here. There is no capture to await.'

afterEach(() => vi.unstubAllGlobals())

async function cancelAgainst(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fn)
  const tools = createPurchaseTools(new ShataleClient('https://api.example.test', 'sk_live_test'), { isSandbox: false })
  const r = await tools.handlers.cancel_purchase({ purchase_id: 'pur_9239', publisher_user_id: 'u1' } as Record<string, unknown>)
  expect(fn).toHaveBeenCalled()
  const text = (r as { content: Array<{ text?: string }> }).content[0]?.text ?? ''
  return {
    isError: (r as { isError?: boolean }).isError,
    text,
    e: (JSON.parse(text) as { error: Record<string, unknown> }).error,
  }
}

describe('a cancel refused because money is moving reaches the agent by its own code', () => {
  for (const [name, sentence] of [
    ['the card may already have been charged', MAY_HAVE_SPENT],
    ['the shop was paid from the pool', SHOP_PAID_FROM_THE_POOL],
  ] as const) {
    it(`${name}: its code, «do not retry», and what Shatale said for the person`, async () => {
      const { isError, text, e } = await cancelAgainst(409, {
        error: sentence,
        code: 'cancel_refused_money_in_flight',
        suggested_fix: 'the API’s own words for a reader of JSON',
        person_message: sentence,
        request_id: 'req_9239',
      })
      expect(isError).toBe(true)
      expect(e.code).toBe('cancel_refused_money_in_flight')
      expect(e.suggested_fix).toBe(FIX)
      expect(e.person_message).toBe(sentence)
      expect(e.request_id).toBe('req_9239')
      // OUR words for the agent, never the API's prose in `message`.
      expect(e.message).not.toBe(sentence)
      expect(String(e.message)).toContain('already moving')
      // Not the generic envelope this refusal used to fall into.
      expect(text).not.toContain('API request failed')
      expect(text).not.toContain('Check your API key')
      expect(text).not.toMatch(/then retry/i)
    })
  }

  // CONTROL: the same 409 WITHOUT the code — what the API answered before — still gets the generic envelope and no
  // person_message. So the forwarding above is the code's doing, not every 409's.
  it('control: a 409 without the code is the generic envelope, with no person_message', async () => {
    const { e } = await cancelAgainst(409, { error: MAY_HAVE_SPENT, person_message: MAY_HAVE_SPENT, request_id: 'req_x' })
    expect(e.code).toBe('api_error')
    expect(String(e.message)).toContain('HTTP 409')
    expect(e.person_message).toBeUndefined()
  })
})
