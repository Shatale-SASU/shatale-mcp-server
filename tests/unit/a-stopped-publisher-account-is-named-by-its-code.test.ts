import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ShataleClient } from '../../src/client.js'
import { ShataleApiError } from '../../src/errors.js'

/**
 * The API answers 403 publisher_suspended or publisher_closed when the account of the publisher the
 * key belongs to is stopped. Both used to reach the agent as the generic 403 envelope, which tells it
 * to check the ids and the key's scope — a key that is fine. Each now arrives by its own code, with
 * words that say the key is not the problem and that the person's own account and card are fine.
 *
 * Driven through the real ShataleClient against a local server, so the code is read from a real
 * response body, by the code path every tool uses.
 */

let server: Server
let url = ''
let answer: { status: number; body: unknown } = { status: 200, body: {} }

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(answer.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

async function refusal(run: () => Promise<unknown>): Promise<ShataleApiError> {
  try {
    await run()
  } catch (e) {
    expect(e).toBeInstanceOf(ShataleApiError)
    return e as ShataleApiError
  }
  throw new Error('the call did not fail')
}

const purchase = {
  publisher_user_id: 'u1',
  agent_id: 'agt_1',
  merchant: 'shop.example',
  amount: 10,
  currency: 'EUR',
  description: 'a test purchase',
}

const GENERIC_403_ADVICE = /scope/i

const WORDS = {
  publisher_suspended: {
    message: "This service's Shatale account is suspended, so it can't make purchases right now.",
    suggested_fix:
      "The key and ids are correct: don't change the key and don't retry. Tell the person this service can't buy through Shatale right now, and that nothing is wrong with their own account or card.",
  },
  publisher_closed: {
    message: "This service's Shatale account is closed, so it can no longer make purchases.",
    suggested_fix:
      "The key and ids are correct, but this won't change: don't change the key and don't retry. Tell the person this service can no longer buy through Shatale, and that nothing is wrong with their own account or card.",
  },
} as const

describe('a stopped publisher account reaches the agent by its own code', () => {
  for (const [code, state] of [
    ['publisher_suspended', 'suspended'],
    ['publisher_closed', 'closed'],
  ] as const) {
    it(`${code}: its own words, not the generic 403 advice, and not the server's prose`, async () => {
      answer = {
        status: 403,
        body: { error: 'Your publisher account has been ' + state + '. Contact support.', code, request_id: 'r1' },
      }
      const e = await refusal(() => new ShataleClient(url, 'sk_live_x').requestPurchase(purchase))
      expect(e.code).toBe(code)
      expect(e.message).toBe(WORDS[code].message)
      expect(e.suggested_fix).toBe(WORDS[code].suggested_fix)
      expect(e.message).not.toContain('Contact support')
      expect(e.suggested_fix).not.toMatch(GENERIC_403_ADVICE)
    })
  }

  it('control: a 403 with a code not on the list still gets the generic advice', async () => {
    answer = { status: 403, body: { error: 'nope', code: 'forbidden', request_id: 'r2' } }
    const e = await refusal(() => new ShataleClient(url, 'sk_live_x').requestPurchase(purchase))
    expect(e.code).not.toBe('publisher_suspended')
    expect(e.suggested_fix ?? '').toMatch(GENERIC_403_ADVICE)
  })
})
