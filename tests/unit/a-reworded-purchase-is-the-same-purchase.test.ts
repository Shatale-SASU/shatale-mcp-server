import { describe, test, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * SHAT-9503. A REWORDED PURCHASE IS THE SAME PURCHASE.
 *
 * An agent that repeats request_purchase — after a timeout, or because it lost track of its own call — rarely
 * repeats the description word for word. The derived idempotency key used to hash the description, so the same
 * purchase described twice in different words got two keys, and the API created two purchases: the person paid
 * twice. The key is now the person, the agent, the shop's host, the amount and the currency (and the shipping
 * flag, when it is set).
 *
 * Walked through the real tool against a stubbed upstream: the key is read from the body that reached fetch, not
 * from the helper that builds it, so a path that bypassed the helper would be caught too.
 */

const BASE = 'https://api.example.test'

const PURCHASE = {
  publisher_user_id: 'u_reworded',
  agent_id: 'agent_reworded',
  merchant: 'https://shop.example/a',
  amount: 49.99,
  currency: 'EUR',
  description: 'Blue running shoes, size 42',
}

type Purchase = typeof PURCHASE

/** The idempotency_key in the body the request_purchase tool sent for this input. */
async function keySentFor(input: Purchase): Promise<string> {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify({ purchase_id: 'pur_reworded', status: 'pending_approval' }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
  const tools = createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_reworded'), { isSandbox: true }).handlers
  const result = await tools.request_purchase({ ...input })
  expect(result.isError).not.toBe(true)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const init = fetchMock.mock.calls[0][1]
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>
  expect(typeof body.idempotency_key).toBe('string')
  return body.idempotency_key as string
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SHAT-9503: a reworded purchase is the same purchase', () => {
  test('two descriptions of one purchase send ONE key', async () => {
    const first = await keySentFor(PURCHASE)
    const second = await keySentFor({ ...PURCHASE, description: 'running shoes (blue, EU 42)' })
    expect(second).toBe(first)
  })

  test('two addresses at the same shop send ONE key', async () => {
    const first = await keySentFor(PURCHASE)
    const second = await keySentFor({ ...PURCHASE, merchant: 'https://shop.example/b' })
    expect(second).toBe(first)
  })

  test('the same shop written as a bare domain, in capitals or with www sends ONE key', async () => {
    const first = await keySentFor(PURCHASE)
    for (const merchant of ['shop.example', 'SHOP.EXAMPLE', 'https://www.shop.example/checkout?x=1', ' shop.example/b ']) {
      expect(await keySentFor({ ...PURCHASE, merchant }), merchant).toBe(first)
    }
  })

  // CONTROLS: the key did not become a constant. Each field that is still the purchase changes it.
  test('another amount, currency, shop, agent or person sends ANOTHER key', async () => {
    const first = await keySentFor(PURCHASE)
    const others: Array<[string, Purchase]> = [
      ['amount', { ...PURCHASE, amount: 50 }],
      ['currency', { ...PURCHASE, currency: 'USD' }],
      ['shop', { ...PURCHASE, merchant: 'https://other-shop.example/a' }],
      ['subdomain', { ...PURCHASE, merchant: 'https://eu.shop.example/a' }],
      ['agent_id', { ...PURCHASE, agent_id: 'agent_other' }],
      ['publisher_user_id', { ...PURCHASE, publisher_user_id: 'u_other' }],
    ]
    for (const [field, input] of others) {
      expect(await keySentFor(input), field).not.toBe(first)
    }
  })

  test('a merchant that is a name, not a domain, still keys the purchase', async () => {
    const nike = await keySentFor({ ...PURCHASE, merchant: 'Nike Store' })
    expect(await keySentFor({ ...PURCHASE, merchant: 'nike store' })).toBe(nike)
    expect(await keySentFor({ ...PURCHASE, merchant: 'Adidas Store' })).not.toBe(nike)
  })
})
