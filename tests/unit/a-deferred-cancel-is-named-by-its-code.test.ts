import { describe, it, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * SHAT-9459 — a cancel that cannot finish right now reaches the agent by its own code, as NOT final.
 *
 * DELETE /v1/purchases/{id} answers 409 cancel_deferred_try_later when the pass that completes a cancel over a live
 * card lease is not running. Nothing was cancelled and the hold stands; the same cancel can go through later. Without
 * this entry the refusal reached the agent as the generic «API request failed (HTTP 409)» — which a client reads as
 * the FINAL refusal of a cancel (cancel_refused_money_in_flight's bare form), and the person was told the purchase
 * could not be cancelled. Driven through the real cancel_purchase tool, so what is checked is what the agent receives.
 */

// The suggested_fix for this code, verbatim — the API's suggestedFix for it is the same sentence. EDIT BOTH.
const FIX =
  "Nothing was cancelled and the purchase's hold still stands; this is not a final refusal. Try the cancel " +
  'again later. Tell the person what Shatale said; do not tell them the purchase was cancelled or that it cannot be.'
// The API's sentence for the person (shatale-api, api/v1/a_person_cancels_their_own_purchase.go), byte for byte.
const TRY_LATER = "We couldn't cancel this purchase right now, so nothing was cancelled. Try again later."

afterEach(() => vi.unstubAllGlobals())

async function cancelAgainst(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fn)
  const tools = createPurchaseTools(new ShataleClient('https://api.example.test', 'sk_live_test'), { isSandbox: false })
  const r = await tools.handlers.cancel_purchase({ purchase_id: 'pur_9459', publisher_user_id: 'u1' } as Record<string, unknown>)
  expect(fn).toHaveBeenCalled()
  const text = (r as { content: Array<{ text?: string }> }).content[0]?.text ?? ''
  return {
    isError: (r as { isError?: boolean }).isError,
    text,
    e: (JSON.parse(text) as { error: Record<string, unknown> }).error,
  }
}

describe('a cancel that cannot finish now reaches the agent by its own code', () => {
  it('its code, «try again later», and what Shatale said for the person', async () => {
    const { isError, text, e } = await cancelAgainst(409, {
      error: TRY_LATER,
      code: 'cancel_deferred_try_later',
      suggested_fix: 'the API’s own words for a reader of JSON',
      person_message: TRY_LATER,
      request_id: 'req_9459',
    })
    expect(isError).toBe(true)
    expect(e.code).toBe('cancel_deferred_try_later')
    expect(e.suggested_fix).toBe(FIX)
    expect(e.person_message).toBe(TRY_LATER)
    expect(e.request_id).toBe('req_9459')
    // OUR words for the agent, never the API's prose in `message`.
    expect(e.message).not.toBe(TRY_LATER)
    expect(String(e.message)).toMatch(/right now/)
    // Not the generic envelope, and not the words of the final refusal.
    expect(text).not.toContain('API request failed')
    expect(text).not.toContain('already moving')
    expect(text).not.toMatch(/do not retry/i)
  })

  // CONTROL: the final refusal is still its own code, untouched by this entry.
  it('control: cancel_refused_money_in_flight still says «do not retry»', async () => {
    const { e } = await cancelAgainst(409, { error: 'x', code: 'cancel_refused_money_in_flight', request_id: 'req_c' })
    expect(e.code).toBe('cancel_refused_money_in_flight')
    expect(String(e.suggested_fix)).toMatch(/Do not retry/)
  })
})
