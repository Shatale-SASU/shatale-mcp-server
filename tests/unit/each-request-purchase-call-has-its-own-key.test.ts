import { describe, test, expect, vi, afterEach } from 'vitest'
import { ShataleClient, toPurchaseWireBody } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'
import { NO_REPLY_WITH_KEY_FIX, UNKNOWN_CAUSE } from '../../src/errors.js'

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
async function callOnce(input: Record<string, unknown>, answer: Answer = created, hosted = false) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer())
  vi.stubGlobal('fetch', fetchMock)
  const tools = createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_each_call'), { isSandbox: true, hosted }).handlers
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

/**
 * SHAT-9503. THE KEY THAT WAS SENT IS SHOWN TO THE AGENT — ON SUCCESS AND ON ANY ERROR.
 *
 * A key made for each call is of no use to an agent that cannot see it: after a network error or a timeout it would
 * repeat the purchase without one and get a second purchase. So request_purchase answers with the idempotency_key
 * that went out in the POST — the one it made or the caller's own — and the error envelope carries it too. It is
 * the value WE sent, never one read from the API's answer.
 */
describe('SHAT-9503: the key that was sent is shown to the agent', () => {
  const parsed = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text) as Record<string, unknown>
  const errorOf = (result: { content: Array<{ text: string }> }) => parsed(result).error as Record<string, unknown>

  test('a successful answer carries the key that went out in the POST', async () => {
    const { posts, result } = await callOnce(PURCHASE)
    expect(result.isError).not.toBe(true)
    expect(posts[0].idempotency_key).toMatch(/^mcp-[0-9a-f]{32}$/)
    expect(parsed(result).idempotency_key).toBe(posts[0].idempotency_key)
  })

  test("a key in the API's answer does not replace the one we sent", async () => {
    const { posts, result } = await callOnce(PURCHASE, () =>
      new Response(JSON.stringify({ purchase_id: 'pur_each_call', status: 'pending_approval', idempotency_key: 'from-the-api' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    )
    expect(parsed(result).idempotency_key).toBe(posts[0].idempotency_key)
  })

  test('a network error carries the key that went out in the POST', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => {
      throw new TypeError('fetch failed')
    })
    expect(result.isError).toBe(true)
    expect(errorOf(result).idempotency_key).toBe(posts[0].idempotency_key)
    expect(typeof errorOf(result).idempotency_key).toBe('string')
  })

  test('a 503 carries the key that went out in the POST', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => new Response('{}', { status: 503 }))
    expect(result.isError).toBe(true)
    expect(errorOf(result).idempotency_key).toBe(posts[0].idempotency_key)
    expect(typeof errorOf(result).idempotency_key).toBe('string')
  })

  test('a timeout carries the key that went out in the POST', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    })
    expect(result.isError).toBe(true)
    expect(errorOf(result).idempotency_key).toBe(posts[0].idempotency_key)
    expect(typeof errorOf(result).idempotency_key).toBe('string')
  })

  test("a key in the API's error body does not replace the one we sent", async () => {
    const { posts, result } = await callOnce(PURCHASE, () =>
      new Response(JSON.stringify({ error: 'x', idempotency_key: 'from-the-api', request_id: 'req_9503' }), { status: 422 }),
    )
    expect(result.isError).toBe(true)
    expect(errorOf(result).idempotency_key).toBe(posts[0].idempotency_key)
  })

  test('a repeat with the key from the error sends that same key', async () => {
    const failed = await callOnce(PURCHASE, () => {
      throw new TypeError('fetch failed')
    })
    const key = errorOf(failed.result).idempotency_key
    const repeat = await callOnce({ ...PURCHASE, idempotency_key: key })
    expect(repeat.posts[0].idempotency_key).toBe(key)
    expect(parsed(repeat.result).idempotency_key).toBe(key)
  })

  test('a repeat with the key from the answer sends that same key', async () => {
    const first = await callOnce(PURCHASE)
    const key = parsed(first.result).idempotency_key
    const repeat = await callOnce({ ...PURCHASE, idempotency_key: key })
    expect(repeat.posts[0].idempotency_key).toBe(key)
  })

  test("the caller's own key comes back as it is, on success and on error", async () => {
    const own = { ...PURCHASE, idempotency_key: 'caller-key-shown-9503' }
    expect(parsed((await callOnce(own)).result).idempotency_key).toBe('caller-key-shown-9503')
    const failed = await callOnce(own, () => new Response('{}', { status: 503 }))
    expect(errorOf(failed.result).idempotency_key).toBe('caller-key-shown-9503')
  })
})

// The key alone is not enough: the ADVICE beside it must send the agent to it. On a keyed call with no reply the outcome
// is unknown — the purchase may exist — so «nothing in the request has been judged, retry» is false and leads to a retry
// without the key, or to telling the person nothing was bought.
describe('SHAT-9503: with no reply, the advice sends the agent to the key it was given', () => {
  const parsed = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text) as Record<string, unknown>
  const errorOf = (result: { content: Array<{ text: string }> }) => parsed(result).error as Record<string, unknown>
  const noReply: Array<[string, () => never]> = [
    ['a network error', () => { throw new TypeError('fetch failed') }],
    ['a timeout', () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }],
  ]

  test.each(noReply)('%s: the advice is the keyed one, and names the key that is in the error', async (_name, answer) => {
    const { result } = await callOnce(PURCHASE, answer)
    const error = errorOf(result) as { suggested_fix?: string; idempotency_key?: string }
    expect(error.suggested_fix, 'the advice beside the key is not the keyed one').toBe(NO_REPLY_WITH_KEY_FIX)
    expect(error.suggested_fix).toContain('idempotency_key')
    expect(error.suggested_fix, 'the advice still says nothing was judged').not.toBe(UNKNOWN_CAUSE.suggested_fix)
    expect(error.suggested_fix?.toLowerCase()).not.toContain('nothing in the request has been judged')
  })

  test('the keyed advice says the same purchase comes back, and warns against both unsafe readings', () => {
    expect(NO_REPLY_WITH_KEY_FIX).toMatch(/same purchase/i)
    expect(NO_REPLY_WITH_KEY_FIX).toMatch(/not a second one/i)
    expect(NO_REPLY_WITH_KEY_FIX).toMatch(/do not retry without it/i)
    expect(NO_REPLY_WITH_KEY_FIX).toMatch(/do not tell the person nothing was bought/i)
  })

  test.each([500, 502, 503, 504])('a %i says nothing about the purchase — a proxy\'s 502/504 is a lost reply: the keyed advice', async status => {
    const { posts, result } = await callOnce(PURCHASE, () => new Response('<html>bad gateway</html>', { status }))
    const error = errorOf(result) as { code?: string; suggested_fix?: string; idempotency_key?: string }
    expect(error.code).toBe('upstream_error')
    expect(error.idempotency_key, `${status}: the key is not the one sent`).toBe(posts[0].idempotency_key)
    expect(error.suggested_fix, `${status}: «retry shortly» with no key is left beside the key`).toBe(NO_REPLY_WITH_KEY_FIX)
  })

  test('a 2xx whose body cannot be read says nothing about the purchase either: the keyed advice', async () => {
    const { posts, result } = await callOnce(PURCHASE, () => new Response('{"purchase_id": "pur_', { status: 201 }))
    const error = errorOf(result) as { suggested_fix?: string; idempotency_key?: string }
    expect(error.idempotency_key).toBe(posts[0].idempotency_key)
    expect(error.suggested_fix).toBe(NO_REPLY_WITH_KEY_FIX)
  })

  test('where the server answered with a reason, its own advice stands — the keyed text is not put over it', async () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429]) {
      const { result } = await callOnce(PURCHASE, () => new Response('{}', { status }))
      const error = errorOf(result) as { suggested_fix?: string; idempotency_key?: string }
      expect(error.idempotency_key, `${status}: the key is gone`).toBeTypeOf('string')
      expect(error.suggested_fix, `${status}: the server's answer was overwritten by the no-reply advice`).not.toBe(NO_REPLY_WITH_KEY_FIX)
    }
  })
})

/**
 * No POST, no key. A key in an error tells the agent «this may have gone out; repeat with it» — false for a call
 * that never sent anything. Two ways to fail before the POST: the input is refused, or the wire body cannot be
 * built. The second throws inside the try that attaches the key, so it is safe only because the input check refuses
 * the same amounts first; the grid below holds that, instead of the code's shape.
 */
describe('SHAT-9503: a call that sent nothing carries no key and no keyed advice', () => {
  const parsed = (result: { content: Array<{ text: string }> }) => result.content[0].text

  // Both servers: the hosted one checks its input with a schema of its own (no person, no agent in it).
  const HOSTED_PURCHASE = { merchant: PURCHASE.merchant, amount: PURCHASE.amount, currency: PURCHASE.currency, description: PURCHASE.description }
  const servers = [
    ['the local server', false, PURCHASE],
    ['the hosted server', true, HOSTED_PURCHASE],
  ] as const

  test.each(servers)('%s: a well-formed purchase is sent — the grid below is not refusing everything', async (_n, hosted, base) => {
    const { fetchCalls } = await callOnce({ ...base }, created, hosted)
    expect(fetchCalls).toBe(1)
  })

  test.each(servers)('%s — refused input: no POST, and the answer names no key', async (_n, hosted, base) => {
    const { posts, result, fetchCalls } = await callOnce({ ...base, amount: 4.555 }, created, hosted)
    expect(result.isError).toBe(true)
    expect(fetchCalls).toBe(0)
    expect(posts).toHaveLength(0)
    expect(parsed(result)).not.toContain('idempotency_key')
    expect(parsed(result)).not.toContain(NO_REPLY_WITH_KEY_FIX)
  })

  const amounts = [4.555, 1.0001, 0.1 + 0.2, 4.5, 12.345, 1.2345, 99999.999, 0.005, 1e-7]
  const currencies = ['EUR', 'USD', 'JPY', 'KRW', 'BHD', 'KWD', 'CLF', 'eur']
  test.each(servers)('%s: every amount the wire body cannot carry is refused before the key is made', async (_n, hosted, base) => {
    let throwing = 0
    for (const currency of currencies) {
      for (const amount of amounts) {
        let wireThrows = false
        try {
          toPurchaseWireBody({ ...PURCHASE, amount, currency } as never, false)
        } catch {
          wireThrows = true
        }
        if (!wireThrows) continue
        throwing++
        const { result, fetchCalls } = await callOnce({ ...base, amount, currency }, created, hosted)
        expect(fetchCalls, `${amount} ${currency}: sent though the wire body cannot be built`).toBe(0)
        expect(parsed(result), `${amount} ${currency}: a key for a call that sent nothing`).not.toContain('idempotency_key')
      }
    }
    // Positive control: the grid does reach the wire refusal, or this test would hold vacuously.
    expect(throwing).toBeGreaterThan(5)
  })
})
