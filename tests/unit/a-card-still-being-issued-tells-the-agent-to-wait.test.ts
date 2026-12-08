import { describe, it, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * A purchase whose card is still being issued while the hold on the person's card stands is answered with
 * deferred_reason card_pending (retry_advice retry_soon), and the API issues the card again on its own. An agent that
 * reads it as a failure requests the purchase again — a second hold on the same person's card. The two tools whose
 * answers carry deferred_reason (request_purchase, get_purchase_status — the API's own response fixture names no
 * other) tell the agent what to do with it, in these words.
 */

// The words, byte for byte.
const NOTE =
  "If an answer carries deferred_reason card_pending: Don't request this purchase again: it is still in progress. " +
  "Check its status again in 2 minutes. If it is still not ready after 15 minutes, the hold is released: tell the " +
  "person the purchase wasn't made and nothing was charged, and offer to try again."

afterEach(() => vi.unstubAllGlobals())

const toolsOf = (hosted: boolean) =>
  createPurchaseTools(new ShataleClient('https://api.example.test', 'sk_live_test'), { isSandbox: false, hosted }).tools

describe('card_pending is explained to the agent on the tools that can read it', () => {
  for (const hosted of [false, true]) {
    for (const name of ['request_purchase', 'get_purchase_status']) {
      it(`${name}${hosted ? ' (hosted)' : ''} says what to do on card_pending`, () => {
        const tool = toolsOf(hosted).find((t) => t.name === name)
        expect(tool, `${name} is not on the server`).toBeDefined()
        expect(tool!.description).toContain(NOTE)
      })
    }
  }

  it('control: a tool whose answers never carry deferred_reason does not say it', () => {
    const tool = toolsOf(false).find((t) => t.name === 'cancel_purchase')
    expect(tool).toBeDefined()
    expect(tool!.description).not.toContain('card_pending')
  })

  it('the answer itself reaches the agent with its code and advice', async () => {
    const body = { purchase_id: 'pur_1', status: 'created', deferred_reason: 'card_pending', retry_advice: 'retry_soon', deferred_message: 'm' }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })))
    const handlers = createPurchaseTools(new ShataleClient('https://api.example.test', 'sk_live_test'), { isSandbox: false }).handlers
    const r = (await handlers.get_purchase_status({ purchase_id: 'pur_1', publisher_user_id: 'u1' } as Record<string, unknown>)) as {
      isError?: boolean
      content: Array<{ text?: string }>
    }
    expect(r.isError).not.toBe(true)
    const got = JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>
    expect(got.deferred_reason).toBe('card_pending')
    expect(got.retry_advice).toBe('retry_soon')
  })
})
