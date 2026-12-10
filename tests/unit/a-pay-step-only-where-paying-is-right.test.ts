import { describe, test, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ShataleClient } from '../../src/client.js'
import {
  createPurchaseTools,
  withRequestNextStep,
  withAwaitNextStep,
  NEXT_STEP_PAY_IF_NOT_PAID,
  FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY,
} from '../../src/tools/purchase.js'
import { createRevealTools } from '../../src/tools/reveal.js'
import { cardCredentials } from '../fixtures/api-response-shapes.js'

/**
 * SHAT-9099, money class — the pay step goes out only where paying is right, and it is CONDITIONAL.
 *
 * Two ways a «reveal_card and pay once» becomes a second payment:
 *   1. the purchase answer already says money moved, or the card must not be used again — the fields below;
 *   2. the agent HAS paid, and the purchase stays payment_ready for hours or days until the shop collects the
 *      money: a repeated request_purchase with the same key (an idempotent replay) and a repeated
 *      await_purchase_approval answer exactly as they did before the payment.
 * The first takes the step away. The second cannot be seen in the answer, so the step itself asks whether the
 * agent has paid (NEXT_STEP_PAY_IF_NOT_PAID). Every test compares against that one constant: its words are pinned,
 * byte for byte, in the-agent-is-told-the-order-in-the-products-words.test.ts.
 */

const BASE = 'https://api.example.test'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** One value per field that SPEAKS, as the API writes it (and one it might write next). */
const SPEAKING: Record<(typeof FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY)[number], unknown[]> = {
  money_not_collected: [true],
  money_may_have_moved: [true],
  last_checkout_refusal: ['card_declined_at_checkout'],
  person_payment: ['none', 'requested', 'paid', 'written_off'],
  issuer_refusal: ['issuer_declined'],
  parked_for_review: [true],
  person_refund: ['returning', 'returned'],
}

describe('the fields that take the pay step away', () => {
  test('are exactly these', () => {
    expect([...FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY]).toEqual(Object.keys(SPEAKING))
  })

  // One case per field, so a field dropped from the check reddens its own line.
  describe.each(Object.entries(SPEAKING))('%s', (field, values) => {
    test('request_purchase at payment_ready: no pay step while it speaks', () => {
      for (const value of values) {
        const sent = { purchase_id: 'p', status: 'payment_ready', is_ready: true, [field]: value }
        expect(withRequestNextStep(sent), `${field}=${JSON.stringify(value)}`).toEqual(sent)
      }
    })

    test('await_purchase_approval approved at payment_ready: no pay step while it speaks', () => {
      for (const value of values) {
        const sent = { outcome: 'approved', purchase: { status: 'payment_ready', is_ready: true, [field]: value } }
        expect(withAwaitNextStep(sent), `${field}=${JSON.stringify(value)}`).toEqual(sent)
      }
    })
  })

  test('is_ready false (the API\'s own word that it is not ready) takes it away too', () => {
    expect(withRequestNextStep({ status: 'payment_ready', is_ready: false })).not.toHaveProperty('next_step')
    expect(withAwaitNextStep({ outcome: 'approved', purchase: { status: 'payment_ready', is_ready: false } })).not.toHaveProperty('next_step')
  })

  test('control: a field that is absent, null, false or empty does not speak — the step stays', () => {
    for (const quiet of [{}, { money_may_have_moved: false }, { last_checkout_refusal: null }, { person_payment: '' }]) {
      const sent = { status: 'payment_ready', is_ready: true, ...quiet }
      expect(withRequestNextStep(sent), JSON.stringify(quiet)).toEqual({ ...sent, next_step: NEXT_STEP_PAY_IF_NOT_PAID })
      expect(withAwaitNextStep({ outcome: 'approved', purchase: sent }), JSON.stringify(quiet)).toEqual({
        outcome: 'approved',
        purchase: sent,
        next_step: NEXT_STEP_PAY_IF_NOT_PAID,
      })
    }
  })
})

// ── After the card was revealed: a repeated request and a repeated wait say the SAME conditional text ──────────

type Shape = string | Shape[] | { [k: string]: Shape }
const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'api', 'mcp_wire_responses.json'), 'utf8'),
) as { routes: { method: string; path: string; responses: { variant: string; shape: Shape }[] }[] }

function shapeOf(method: string, path: string, variant: string): Shape {
  const route = fixture.routes.find((r) => r.method === method && r.path === path)
  const v = route?.responses.find((x) => x.variant === variant)
  if (!v) throw new Error(`no ${variant} variant of ${method} ${path} in the API's fixture`)
  return v.shape
}

/** A body of the API's own shape: every key it writes, a value of its type. */
function bodyOf(shape: Shape, key = ''): unknown {
  if (Array.isArray(shape)) return []
  if (typeof shape === 'object') return Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, bodyOf(s, k)]))
  if (shape === 'boolean') return false
  if (shape === 'integer' || shape === 'number') return 0
  if (shape === 'null') return null
  return `${key}_value`
}

const PURCHASE = 'pur_9099_replay'
/** The purchase after approval, card issued — the answer before AND after the agent paid. */
const READY = {
  ...(bodyOf(shapeOf('POST', '/v1/purchases', 'minimal')) as Record<string, unknown>),
  purchase_id: PURCHASE,
  status: 'payment_ready',
  category: 'ready',
  is_ready: true,
}
const AWAIT_READY = {
  ...(bodyOf(shapeOf('GET', '/v1/purchases/{id}/await-approval', 'still_waiting')) as Record<string, unknown>),
  outcome: 'approved',
  purchase: {
    ...((bodyOf(shapeOf('GET', '/v1/purchases/{id}/await-approval', 'still_waiting')) as { purchase: object }).purchase),
    purchase_id: PURCHASE,
    status: 'payment_ready',
    category: 'ready',
    is_ready: true,
  },
}

describe('after the card was revealed, a repeat says exactly the conditional text', () => {
  test('request_purchase with the same key (the API marks it a replay), reveal_card, then the wait twice', async () => {
    const posts: { key: unknown; replay: boolean }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        if (init?.method === 'POST' && url.pathname === '/v1/purchases') {
          const replay = posts.length > 0
          posts.push({ key: JSON.parse(String(init.body)).idempotency_key, replay })
          // The API answers a replay 201 with the same body and the header its idempotency layer uses.
          return new Response(JSON.stringify(READY), {
            status: 201,
            headers: replay ? { 'Idempotent-Replay': 'true' } : {},
          })
        }
        if (url.pathname === `/v1/purchases/${PURCHASE}/card-credentials`) {
          return new Response(JSON.stringify(cardCredentials()), { status: 200 })
        }
        if (url.pathname === `/v1/purchases/${PURCHASE}/await-approval`) {
          return new Response(JSON.stringify(AWAIT_READY), { status: 200 })
        }
        return new Response(JSON.stringify({ error: 'not in this script' }), { status: 404 })
      }),
    )
    const client = new ShataleClient(BASE, 'sk_sandbox_9099')
    const purchase = createPurchaseTools(client, { isSandbox: true }).handlers
    const reveal = createRevealTools(client).handlers
    const args = {
      publisher_user_id: 'u_9099',
      agent_id: 'agent_9099',
      merchant: 'shop.example',
      amount: 12,
      currency: 'EUR',
      description: 'one purchase',
      idempotency_key: 'key_9099_once',
    }
    const nextStepOf = (res: { content: { text: string }[] }) => JSON.parse(res.content[0].text).next_step

    const first = await purchase.request_purchase(args)
    expect(nextStepOf(first)).toBe(NEXT_STEP_PAY_IF_NOT_PAID)

    const revealed = await reveal.reveal_card({ purchase_id: PURCHASE, publisher_user_id: 'u_9099' })
    expect(revealed.isError, revealed.content[0].text.slice(0, 200)).not.toBe(true)

    const replay = await purchase.request_purchase(args)
    expect(posts.map((p) => p.key)).toEqual(['key_9099_once', 'key_9099_once'])
    expect(posts[1].replay).toBe(true)
    expect(nextStepOf(replay), 'the replay after the payment must not say «pay» without the condition').toBe(
      NEXT_STEP_PAY_IF_NOT_PAID,
    )

    for (let i = 0; i < 2; i++) {
      const waited = await purchase.await_purchase_approval({ purchase_id: PURCHASE, publisher_user_id: 'u_9099' })
      expect(nextStepOf(waited), `wait ${i + 1}`).toBe(NEXT_STEP_PAY_IF_NOT_PAID)
    }
  })
})
