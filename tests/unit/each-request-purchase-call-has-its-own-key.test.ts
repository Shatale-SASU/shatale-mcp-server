import { describe, test, expect, vi, afterEach } from 'vitest'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * SHAT-9503. EACH request_purchase CALL HAS ITS OWN IDEMPOTENCY KEY.
 *
 * The key used to be derived from the purchase's fields. The API looks a purchase up by (agent, idempotency key) with
 * no time limit, so a derived key turned a legitimate second, identical purchase — the same coffee next week — into
 * a replay of the first one. Without a key from the caller, the server now makes a new random key for each call;
 * a caller's own key is still sent as it is. Duplicates sent close together are the API's to catch.
 *
 * There is no retry inside a call: ShataleClient.request issues exactly one fetch, and a failed one is reported to
 * the agent, not repeated. So "a retry inside the call reuses the key" has nothing to hold on to here; what is held
 * instead is that one call sends exactly one POST, also when that POST fails.
 *
 * Walked through the real tool against a stubbed upstream: keys are read from the bodies that reached fetch.
 */

const BASE = 'https://api.example.test'

const PURCHASE = {
  publisher_user_id: 'u_each_call',
  agent_id: 'agent_each_call',
  merchant: 'shop.example',
  amount: 4.5,
  currency: 'EUR',
  description: 'Flat white',
}

type Answer = () => Response | Promise<Response>
const created: Answer = () =>
  new Response(JSON.stringify({ purchase_id: 'pur_each_call', status: 'pending_approval' }), {
    status: 201,
    headers: { 'content-type': 'application/json' },
  })

/** Calls request_purchase once with `input`; returns every body POSTed to /v1/purchases and the tool result. */
async function callOnce(input: Record<string, unknown>, answer: Answer = created) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer())
  vi.stubGlobal('fetch', fetchMock)
  const tools = createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_each_call'), { isSandbox: true }).handlers
  const result = await tools.request_purchase({ ...input })
  const posts = fetchMock.mock.calls
    .filter(([url, init]) => String(url).endsWith('/v1/purchases') && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>)
  return { posts, result, fetchCalls: fetchMock.mock.calls.length }
}

async function keyOfOneCall(input: Record<string, unknown>): Promise<unknown> {
  const { posts, result } = await callOnce(input)
  expect(result.isError).not.toBe(true)
  expect(posts).toHaveLength(1)
  return posts[0].idempotency_key
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SHAT-9503: each request_purchase call has its own idempotency key', () => {
  test('two calls with the SAME fields send two DIFFERENT keys', async () => {
    const first = await keyOfOneCall(PURCHASE)
    const second = await keyOfOneCall(PURCHASE)
    expect(second).not.toBe(first)
  })

  test('twenty identical calls send twenty distinct keys, each in the mcp- shape', async () => {
    const keys: unknown[] = []
    for (let i = 0; i < 20; i++) keys.push(await keyOfOneCall(PURCHASE))
    for (const k of keys) expect(k).toMatch(/^mcp-[0-9a-f]{32}$/)
    expect(new Set(keys).size).toBe(20)
  })

  test("the caller's own key is sent as it is, on every call", async () => {
    const own = { ...PURCHASE, idempotency_key: 'caller-key-9503' }
    expect(await keyOfOneCall(own)).toBe('caller-key-9503')
    expect(await keyOfOneCall(own)).toBe('caller-key-9503')
  })

  test('one call sends exactly one POST, with a key', async () => {
    const { posts, fetchCalls } = await callOnce(PURCHASE)
    expect(fetchCalls).toBe(1)
    expect(posts).toHaveLength(1)
    expect(typeof posts[0].idempotency_key).toBe('string')
  })

  test('a call whose POST fails on the network is not retried inside the call', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => {
      throw new TypeError('fetch failed')
    })
    expect(result.isError).toBe(true)
    expect(posts).toHaveLength(1)
  })

  test('a call answered 503 is not retried inside the call', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => new Response('{}', { status: 503 }))
    expect(result.isError).toBe(true)
    expect(posts).toHaveLength(1)
  })
})
