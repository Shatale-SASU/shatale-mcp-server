import { describe, test, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import {
  createPurchaseTools,
  NEXT_STEP_AWAIT_APPROVAL,
  SECOND_PURCHASE_AT_SHOP_NOTE,
} from '../../src/tools/purchase.js'

/**
 * SHAT-9472 — A PENDING PURCHASE ENDS THE TURN OF AN APP THAT DOES NOT WAIT.
 *
 * The API says on every purchase answer to a person's token whether the app ends its turn on pending_approval
 * (ends_turn_on_pending: true unless staff marked it waits_in_turn — Hermes, OpenClaw). An external platform told to keep
 * calling await_purchase_approval held one answer for 10+ minutes. Walked through the real
 * tool against a stubbed upstream:
 *   - ends_turn_on_pending: true → next_step tells the person, ends the turn, names get_purchase_status and the id —
 *     the product's words byte for byte; a second purchase at a shop gets its reason FIRST; no await note;
 *   - false (Hermes) and absent (a publisher's key) → the next step and the note exactly as before.
 *
 * The 260-character cut measured on one external platform is on a tool's ERROR text only: a successful answer reached the
 * model whole (request_purchase 939 characters, next_step at its end). So the order is the product's — the reason first.
 *
 * Mutants (the PR's report): the branch ignores ends_turn_on_pending → red; the reason after the step → red; the
 * await note kept beside the end of the turn → red; a false read as true → red.
 */

const BASE = 'https://api.example.test'

async function requestPurchaseAnswering(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 201, headers: { 'content-type': 'application/json' } })),
  )
  const tools = createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_turn'), { isSandbox: true }).handlers
  const result = await tools.request_purchase({
    publisher_user_id: 'u_turn',
    agent_id: 'agent_turn',
    merchant: 'donate.wikimedia.org',
    amount: 3,
    currency: 'EUR',
    description: 'a donation',
  })
  expect(result.isError).not.toBe(true)
  return JSON.parse(result.content[0].text) as Record<string, unknown>
}

const pending = (extra: Record<string, unknown>) => ({
  purchase_id: 'pur_turn',
  status: 'pending_approval',
  pending_approval_id: 'pa_turn',
  is_ready: false,
  ...extra,
})

// The product's words, byte for byte, with the values filled in.
const END_TURN =
  "Waiting for the person's approval. End your turn now and tell the person: \"Please approve this purchase in the " +
  'Shatale app." Do not wait or retry in this turn. In your next turn, call get_purchase_status with purchase_id ' +
  'pur_turn; continue only if it is approved.'
const REASON =
  "This is the person's second purchase at donate.wikimedia.org, so Shatale asks them to approve it, whatever the " +
  'amount. Tell them this reason.'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SHAT-9472: an app that does not wait ends its turn on pending_approval', () => {
  test('ends_turn_on_pending: true → the end of the turn, in the product words, and no await note', async () => {
    const got = await requestPurchaseAnswering(pending({ ends_turn_on_pending: true }))
    expect(got.next_step).toBe(END_TURN)
    expect(got).not.toHaveProperty('note')
    expect(String(got.next_step)).not.toContain('await_purchase_approval')
  })

  test('a second purchase at a shop: the reason is the FIRST sentence, then the end of the turn; no await note', async () => {
    const got = await requestPurchaseAnswering(pending({ ends_turn_on_pending: true, second_purchase_at_shop: true }))
    expect(got.next_step).toBe(REASON + ' ' + END_TURN)
    expect(got).not.toHaveProperty('note')
  })

  test('ends_turn_on_pending: false (Hermes, OpenClaw) → exactly as before', async () => {
    const got = await requestPurchaseAnswering(pending({ ends_turn_on_pending: false, second_purchase_at_shop: true }))
    expect(got.next_step).toBe(NEXT_STEP_AWAIT_APPROVAL)
    expect(got.note).toBe(SECOND_PURCHASE_AT_SHOP_NOTE)
  })

  test('absent (a publisher key) → exactly as before', async () => {
    const got = await requestPurchaseAnswering(pending({ second_purchase_at_shop: true }))
    expect(got.next_step).toBe(NEXT_STEP_AWAIT_APPROVAL)
    expect(got.note).toBe(SECOND_PURCHASE_AT_SHOP_NOTE)
  })

  test('a purchase that is not pending is not touched by the flag', async () => {
    const got = await requestPurchaseAnswering({ purchase_id: 'pur_turn', status: 'failed', ends_turn_on_pending: true })
    expect(got).not.toHaveProperty('next_step')
  })
})
