import { describe, test, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools, SECOND_PURCHASE_AT_SHOP_NOTE, NEXT_STEP_AWAIT_APPROVAL } from '../../src/tools/purchase.js'

/**
 * A SECOND PURCHASE AT A SHOP TELLS THE AGENT TO WAIT FOR THE PERSON.
 *
 * A person who already has a purchase at a shop that hasn't finished is asked about another one there, whatever
 * their own approval setting. The API answers request_purchase with status pending_approval and
 * second_purchase_at_shop: true. Walked through the real tool against a stubbed upstream: the answer reaches the
 * agent unchanged, with the product's sentence beside it as `note` — and only while it is that question.
 */

const BASE = 'https://api.example.test'

async function requestPurchaseAnswering(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 201, headers: { 'content-type': 'application/json' } })),
  )
  const tools = createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_second'), { isSandbox: true }).handlers
  const result = await tools.request_purchase({
    publisher_user_id: 'u_second',
    agent_id: 'agent_second',
    merchant: 'shop.example',
    amount: 12,
    currency: 'EUR',
    description: 'second purchase',
  })
  expect(result.isError).not.toBe(true)
  expect(result.content).toHaveLength(1)
  // SHAT-9503: every answer also carries the key that went out, last. Held in
  // each-request-purchase-call-has-its-own-key.test.ts; taken off here so this file reads the API's answer.
  const { idempotency_key, ...rest } = JSON.parse(result.content[0].text) as Record<string, unknown>
  expect(idempotency_key).toMatch(/^mcp-[0-9a-f]{32}$/)
  return rest
}

const answer = (extra: Record<string, unknown>) => ({
  purchase_id: 'pur_second',
  status: 'pending_approval',
  pending_approval_id: 'pa_second',
  approval_expires_at: '2026-12-10T03:00:00Z',
  is_ready: false,
  ...extra,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('request_purchase: a second purchase at a shop', () => {
  test('the sentence is the product text, byte for byte', () => {
    expect(SECOND_PURCHASE_AT_SHOP_NOTE).toBe(
      "Waiting for the person's approval. They also already have a purchase at this shop that hasn't finished, so this is a second one. Wait for their answer with await_purchase_approval. Don't request it again.",
    )
  })

  test('pending_approval and marked: the API answer, unchanged, with the sentence as note', async () => {
    const sent = answer({ second_purchase_at_shop: true })
    const got = await requestPurchaseAnswering(sent)
    // SHAT-9099: every pending_approval answer also carries next_step, after the note.
    expect(got).toEqual({ ...sent, note: SECOND_PURCHASE_AT_SHOP_NOTE, next_step: NEXT_STEP_AWAIT_APPROVAL })
  })

  test("the note comes after the API's own keys, in their order", async () => {
    const sent = answer({ second_purchase_at_shop: true })
    const got = await requestPurchaseAnswering(sent)
    expect(Object.keys(got)).toEqual([...Object.keys(sent), 'note', 'next_step'])
  })

  test('pending_approval for another reason: no sentence', async () => {
    const got = await requestPurchaseAnswering(answer({}))
    expect(got).not.toHaveProperty('note')
  })

  test('marked, but no longer waiting for the person: no sentence', async () => {
    for (const status of ['payment_ready', 'blocked', 'cancelled']) {
      const got = await requestPurchaseAnswering(answer({ status, second_purchase_at_shop: true }))
      expect(got, status).not.toHaveProperty('note')
    }
  })

  test('a mark that is not literally true is not read as one', async () => {
    for (const mark of ['true', 1, null]) {
      const got = await requestPurchaseAnswering(answer({ second_purchase_at_shop: mark }))
      expect(got, String(mark)).not.toHaveProperty('note')
    }
  })

  test('a note the API wrote itself is never replaced — not even a null one', async () => {
    for (const note of ['from the API', null, '']) {
      const sent = answer({ second_purchase_at_shop: true, note })
      expect(await requestPurchaseAnswering(sent), String(note)).toEqual({ ...sent, next_step: NEXT_STEP_AWAIT_APPROVAL })
    }
  })
})
