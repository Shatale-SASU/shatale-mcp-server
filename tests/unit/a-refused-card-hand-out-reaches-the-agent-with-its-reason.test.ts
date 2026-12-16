import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRevealTools } from '../../src/tools/reveal.js'
import { ShataleClient } from '../../src/client.js'

// SHAT-9306 — THE CARD DOOR'S THREE REFUSALS ARRIVE IN THEIR OWN WORDS, NOT AS "then retry".
//
// The API counts a purchase's card hand-outs (the first and up to three more, within 30 minutes of the first,
// each after a live check with the issuer) and refuses with 409 card_reveal_limit_reached,
// card_reveal_window_closed or card_reveal_spend_seen. Forwarding the code is not enough: the words are the
// point. A mutant that gave card_reveal_spend_seen the advice «Retry the request» stayed green until these
// cases — and that advice is the repeat payment the refusal exists to stop. The sentences are the product
// owner's, so they are held whole here: the sentence itself is the subject of each case.
describe('a refused card hand-out reaches the agent with its reason', () => {
  const PURCHASE = 'pur_9306'
  const BASE = 'https://api.example.test'

  function upstream(code: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code, message: 'upstream prose', request_id: 'req_9306' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )
  }
  async function reveal() {
    const res = await createRevealTools(new ShataleClient(BASE, 'sk_sandbox_abc')).handlers.reveal_card({
      purchase_id: PURCHASE,
      publisher_user_id: 'usr_9306',
    })
    return JSON.parse(String(res.content[0].text)).error as Record<string, unknown>
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const NOT_AGAIN =
    "Do not retry. Tell the person the card for this purchase can't be given again; if they still want it, " +
    'cancel this purchase and request a new one.'

  const CASES: ReadonlyArray<readonly [string, string, string]> = [
    [
      'card_reveal_limit_reached',
      "This purchase's card has already been handed out the maximum number of times, so it is not handed out again.",
      NOT_AGAIN,
    ],
    [
      'card_reveal_window_closed',
      'The card for this purchase can only be handed out again within 30 minutes of the first time, and that ' +
        'time has passed.',
      NOT_AGAIN,
    ],
    [
      'card_reveal_spend_seen',
      "This purchase's card may already have been used to pay, so it is not handed out again.",
      'Do not pay again. Call get_purchase_status to see whether the payment went through, and tell the person ' +
        'what it says.',
    ],
    // SHAT-9309: two more refusals of the same door.
    [
      'card_reveal_in_progress',
      "Another request is getting this purchase's card right now, so this request did not get it.",
      'Do not retry right away. Wait a moment, then call get_purchase_status; if the purchase still needs paying, ' +
        'ask for the card again.',
    ],
    [
      'card_reveal_held_by_staff',
      "Shatale has taken this purchase's card out of use, so it is not handed out.",
      "Do not retry and do not pay another way. Tell the person this purchase can't be paid right now; they can see " +
        'it in the Shatale app.',
    ],
  ]

  for (const [code, message, fix] of CASES) {
    it(`${code} arrives under its own code, in its own words, and does not invite a retry`, async () => {
      upstream(code)
      const e = await reveal()
      expect(e.code).toBe(code)
      expect(e.message).toBe(message)
      expect(e.suggested_fix).toBe(fix)
      // The upstream prose is never what the agent reads, and the generic envelope's advice is gone.
      expect(String(e.message)).not.toContain('upstream prose')
      expect(String(e.suggested_fix)).not.toContain('Check your API key')
      expect(String(e.suggested_fix)).not.toMatch(/\bRetry the request\b/)
      expect(e.request_id).toBe('req_9306')
    })
  }

  // CONTROL — the same 409 under a code nobody agreed to forward still gets the generic envelope, so the
  // cases above are measuring the forwarding, not a reader that passes anything through.
  it('a 409 under an unforwarded code still arrives as the generic envelope', async () => {
    upstream('card_reveal_invented_upstream')
    const e = await reveal()
    expect(e.code).toBe('api_error')
    expect(String(e.message)).toContain('HTTP 409')
  })
})
