import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRevealTools } from '../../src/tools/reveal.js'
import { buildHostedRoster } from '../../src/hosted/roster.js'
import { ShataleClient } from '../../src/client.js'

/**
 * SHAT-9168 [ДЕНЬГИ] — the answer that hands the agent our card also tells it not to let the card be saved.
 *
 * The agent pays in its own browser. A checkout can offer to keep what it was given: Stripe's «Save my information
 * with Link», a shop's «save this card». A card kept there is our card outside its purchase. The concierge
 * guards this in its own browser code; an agent on this server has nothing but the sentence below, so the sentence
 * comes with the card, on both roads: stdio (createRevealTools as src/index.ts registers it) and hosted
 * (buildHostedRoster, the roster the hosted server serves).
 *
 * THE LITERAL IS THE PIN. It is typed here, not imported: a test comparing a constant with itself proves nothing about
 * the words. Product copy, 11.12.2026 (second wording: «a payment service», not «a wallet»); first step since 16.12.2026 (SHAT-9194).
 */
const DONT_LET_IT_BE_SAVED =
  "Never write the card number, expiry date or CVC in your messages or notes; type them only into the shop's payment form. " +
  'Do this first, before you choose a country or fill in the address: untick any option to save the card or your ' +
  'details with the shop or a payment service (for example "Save my information with Link"). Changing the country ' +
  'can hide that option while it stays ticked. If you can\'t untick it, don\'t pay: tell the person what stopped you.'

// SHAT-9194: «Before you pay» came too late. On a Stripe page the save box vanishes, still ticked, when the country
// changes (stand run, 13.12) — so the instruction is now the FIRST step. Product copy, 16.12.2026, byte for byte.
it('the instruction comes first, before the country and the address — not only before paying', () => {
  expect(DONT_LET_IT_BE_SAVED).toContain('Do this first, before you choose a country or fill in the address:')
  expect(DONT_LET_IT_BE_SAVED).not.toContain('Before you pay')
})

// SHAT-9319 [PAN]: on the live run of 16.12.2026 an agent wrote the expiry date and the CVC into its chat after the
// reveal. The answer now OPENS with the ban, before the saving step. Product copy, 16.12.2026, byte for byte.
it('the answer opens with: never write the card details in a message or a note', () => {
  expect(DONT_LET_IT_BE_SAVED.startsWith("Never write the card number, expiry date or CVC in your messages or notes; type them only into the shop's payment form. Do this first,")).toBe(true)
})

const BASE = 'https://api.example.test'
const CARD = { pan: '4000056655665556', cvv: '123', exp_month: '12', exp_year: '2030', last4: '5556' }

function upstreamAnswersTheCard() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(CARD), { status: 200, headers: { 'Content-Type': 'application/json' } })),
  )
}

const roads = [
  {
    road: 'stdio',
    reveal: (client: ShataleClient) =>
      createRevealTools(client).handlers.reveal_card({ purchase_id: 'pur_9168', publisher_user_id: 'usr_9168' }),
  },
  {
    road: 'hosted',
    reveal: (client: ShataleClient) => buildHostedRoster(client).handlers.reveal_card({ purchase_id: 'pur_9168' }),
  },
]

describe('SHAT-9168: a revealed card comes with «don\'t let it be saved»', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  for (const { road, reveal } of roads) {
    it(`${road}: next_step beside the card is the sentence, byte for byte, and the card's fields are unchanged`, async () => {
      upstreamAnswersTheCard()
      const res = await reveal(new ShataleClient(BASE, 'sk_live_abc'))
      expect(res.isError, String(res.content[0].text)).toBeFalsy()
      const body = JSON.parse(String(res.content[0].text)) as Record<string, unknown>
      expect(
        body.next_step,
        `🔴 the ${road} reveal hands the card without the sentence — an agent paying in its own browser is not told to ` +
          'untick «Save my information with Link», and our card can be kept by the shop or a payment service',
      ).toBe(DONT_LET_IT_BE_SAVED)
      const { next_step: _sentence, ...card } = body
      expect(card).toEqual(CARD)
    })
  }

  it('a refused reveal carries no sentence: there is no card to pay with', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })),
    )
    const res = await createRevealTools(new ShataleClient(BASE, 'sk_live_abc')).handlers.reveal_card({
      purchase_id: 'pur_9168',
      publisher_user_id: 'usr_9168',
    })
    expect(String(res.content[0].text)).toContain('card_credentials_unavailable')
    expect(String(res.content[0].text)).not.toContain('untick')
  })
})
