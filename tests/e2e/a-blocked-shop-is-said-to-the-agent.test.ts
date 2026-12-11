// SHAT-9109: GET /v1/purchases/{id}/checkout-identity answers 404 `shop_blocked_by_person` when the
// person has blocked the purchase's shop in Shatale. There is then no email to give the shop, and the
// agent must stop and tell the person rather than type some other address. This server does not pass
// the API's prose on, so the agent reads only the words written in src/errors.ts.
//
// These cases run the BUILT server over stdio against a small scripted upstream and assert on what the
// agent is handed.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { McpTestClient } from '../harness/mcpClient'
import { CHECKOUT_IDENTITY_404 } from '../../src/errors.js'

const BLOCKED_FIX =
  "The person has blocked this shop in Shatale, so there is no email to give it. Stop here and tell the person. Don't use another email."

// The ordinary caller-id answer to a 404, followed by the one sentence this route adds.
const NOT_FOUND_FIX =
  'Verify the id in the path — pass the id returned by the create call (purchase_id, session_id, etc.). ' +
  'One 404 covers an id that never existed, one belonging to another publisher, and one from the other ' +
  'environment (a sandbox id is not visible to a live key, or the reverse). If the id is right, the route ' +
  'may not be deployed on the environment SHATALE_API_URL points at.' +
  " Don't use another email."

// Upstream prose that must never reach the agent.
const UPSTREAM_PROSE = 'UPSTREAM-PROSE-9109 the person has blocked this shop'

function text(result: { content: Array<{ text: string }> }): string {
  return result.content[0].text as string
}

describe('SHAT-9109: a blocked shop is said to the agent', () => {
  let server: Server
  let url = ''
  let identityAnswer: { status: number; body: unknown } = { status: 200, body: {} }
  let otherAnswer: { status: number; body: unknown } = { status: 200, body: {} }
  let client: McpTestClient

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        const answer = u.pathname.endsWith('/checkout-identity') ? identityAnswer : otherAnswer
        res.writeHead(answer.status, { 'Content-Type': 'application/json' })
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    client = new McpTestClient({ SHATALE_API_KEY: 'sk_sandbox_mock', SHATALE_API_URL: url }, 'blocked-shop')
    await client.initialize()
  })

  afterAll(async () => {
    client.close()
    await new Promise<void>((r) => server.close(() => r()))
  })

  beforeEach(() => {
    identityAnswer = { status: 200, body: {} }
    otherAnswer = { status: 200, body: {} }
  })

  const args = { purchase_id: 'pur_9109', publisher_user_id: 'usr_9109' }

  test('shop_blocked_by_person: get_checkout_customer says the phrase byte for byte, and no upstream prose', async () => {
    identityAnswer = {
      status: 404,
      body: { error: UPSTREAM_PROSE, code: 'shop_blocked_by_person', suggested_fix: UPSTREAM_PROSE, request_id: 'req_9109' },
    }
    const res = await client.callTool('get_checkout_customer', args)
    expect(res.isError).toBe(true)
    const e = JSON.parse(text(res)).error
    expect(e.code).toBe('shop_blocked_by_person')
    expect(e.suggested_fix).toBe(BLOCKED_FIX)
    expect(e.message).toBe('The person has blocked this shop in Shatale.')
    expect(e.request_id).toBe('req_9109')
    expect(text(res)).not.toContain('UPSTREAM-PROSE')
    expect(text(res)).not.toMatch(/Verify the id|SHATALE_API_URL/)
  })

  test('shop_blocked_by_person: get_checkout_cardholder, on the same route, gets the same answer', async () => {
    identityAnswer = { status: 404, body: { code: 'shop_blocked_by_person' } }
    const res = await client.callTool('get_checkout_cardholder', args)
    expect(res.isError).toBe(true)
    const e = JSON.parse(text(res)).error
    expect(e.code).toBe('shop_blocked_by_person')
    expect(e.suggested_fix).toBe(BLOCKED_FIX)
  })

  test('not_found, an unknown code, no code and an unreadable body: the caller-id answer plus "Don\'t use another email."', async () => {
    const bodies: unknown[] = [
      { error: UPSTREAM_PROSE, code: 'not_found', request_id: 'req_nf' },
      { error: UPSTREAM_PROSE, code: 'shop_blocked_by_someone_else' },
      { error: UPSTREAM_PROSE },
      'not json',
    ]
    for (const body of bodies) {
      identityAnswer = { status: 404, body }
      const res = await client.callTool('get_checkout_customer', args)
      expect(res.isError, JSON.stringify(body)).toBe(true)
      const e = JSON.parse(text(res)).error
      expect(e.code, JSON.stringify(body)).toBe('not_found')
      expect(e.suggested_fix, JSON.stringify(body)).toBe(NOT_FOUND_FIX)
      expect(text(res)).not.toContain('UPSTREAM-PROSE')
      expect(text(res)).not.toContain('blocked this shop')
    }
  })

  test('the code is route-local: shop_blocked_by_person on another route is the ordinary 404, with no added sentence', async () => {
    otherAnswer = { status: 404, body: { code: 'shop_blocked_by_person' } }
    for (const tool of ['get_purchase_status', 'get_shipping_address']) {
      const res = await client.callTool(tool, args)
      expect(res.isError, tool).toBe(true)
      const out = text(res)
      expect(out, tool).not.toContain('blocked this shop')
      expect(out, tool).not.toContain("Don't use another email.")
    }
    const status = JSON.parse(text(await client.callTool('get_purchase_status', args))).error
    expect(status.code).toBe('not_found')
    expect(status.suggested_fix).toBe(NOT_FOUND_FIX.slice(0, -" Don't use another email.".length))
  })

  test('every code in the route table is one the shared contract says the API sends', () => {
    const contract = JSON.parse(
      readFileSync(new URL('../fixtures/forwarded-codes.contract.json', import.meta.url), 'utf8'),
    ) as { error_codes: string[] }
    expect(Object.keys(CHECKOUT_IDENTITY_404)).toEqual(['shop_blocked_by_person'])
    for (const code of Object.keys(CHECKOUT_IDENTITY_404)) expect(contract.error_codes).toContain(code)
  })

  test('a 200 on the route is untouched by the 404 table', async () => {
    identityAnswer = {
      status: 200,
      body: { merchant_customer_identity: { name: 'Fixture Person', first_name: 'Fixture', last_name: 'Person', email: 'x@relay.example' } },
    }
    const res = await client.callTool('get_checkout_customer', args)
    expect(res.isError, text(res)).toBeFalsy()
    expect(text(res)).toContain('x@relay.example')
  })
})
