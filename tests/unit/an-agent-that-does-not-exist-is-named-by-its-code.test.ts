import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ShataleClient } from '../../src/client.js'
import { ShataleApiError, forwardedRefusal } from '../../src/errors.js'

/**
 * The API answers an agent_id that names no agent of this publisher with the code agent_not_found:
 * 404 on POST /v1/sandbox/users, 400 on POST /v1/purchases. The agent is told «agent does not exist»,
 * and the advice depends on the key: a sandbox key can create the agent with sandbox_create_agent, a
 * live key cannot — there the agent is created by a person, and the agent is told not to invent one.
 *
 * Driven through the real ShataleClient against a local server, so the code is read from a real
 * response body, by the code path every tool uses.
 */

const SANDBOX_FIX = 'Create the agent first with sandbox_create_agent, then pass its id here.'
const LIVE_FIX = 'Ask for it; do not invent one.'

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
  agent_id: 'agt_invented',
  merchant: 'shop.example',
  amount: 10,
  currency: 'EUR',
  description: 'a test purchase',
}

describe('agent_not_found reaches the agent as «agent does not exist», with advice for the key it holds', () => {
  it('sandbox key, POST /v1/sandbox/users 404', async () => {
    answer = { status: 404, body: { error: 'agent not found', code: 'agent_not_found', request_id: 'r1' } }
    const e = await refusal(() => new ShataleClient(url, 'sk_sandbox_x').createSandboxUser('u1', 'agt_invented'))
    expect(e.toStructured()).toEqual({
      code: 'agent_not_found',
      message: 'agent does not exist',
      suggested_fix: SANDBOX_FIX,
      request_id: 'r1',
    })
  })

  it('sandbox key, POST /v1/purchases 400', async () => {
    answer = { status: 400, body: { error: 'agent does not exist in your sandbox environment', code: 'agent_not_found' } }
    const e = await refusal(() => new ShataleClient(url, 'sk_sandbox_x').requestPurchase(purchase))
    expect(e.code).toBe('agent_not_found')
    expect(e.message).toBe('agent does not exist')
    expect(e.suggested_fix).toBe(SANDBOX_FIX)
  })

  it('live key, POST /v1/purchases 400: no tool to point at, so the advice is not to invent one', async () => {
    answer = { status: 400, body: { error: 'agent does not exist in your live environment', code: 'agent_not_found' } }
    const e = await refusal(() => new ShataleClient(url, 'sk_live_x').requestPurchase(purchase))
    expect(e.code).toBe('agent_not_found')
    expect(e.message).toBe('agent does not exist')
    expect(e.suggested_fix).toBe(LIVE_FIX)
    expect(e.suggested_fix).not.toContain('sandbox_create_agent')
  })

  it('forwardedRefusal: the key decides the advice of agent_not_found and of no other code', () => {
    expect(forwardedRefusal('agent_not_found', undefined, undefined, 'sandbox')?.suggested_fix).toBe(SANDBOX_FIX)
    expect(forwardedRefusal('agent_not_found', undefined, undefined, 'live')?.suggested_fix).toBe(LIVE_FIX)
    expect(forwardedRefusal('agent_not_found', undefined, undefined, 'none')?.suggested_fix).toBe(LIVE_FIX)
    // Control: a code without key-dependent advice gives the same advice for every key.
    const a = forwardedRefusal('sandbox_no_pan', undefined, undefined, 'sandbox')?.suggested_fix
    const b = forwardedRefusal('sandbox_no_pan', undefined, undefined, 'live')?.suggested_fix
    expect(a).toBeTruthy()
    expect(a).toBe(b)
  })

  it('CONTROL: the same statuses without the code keep their own answers', async () => {
    answer = { status: 404, body: { error: 'not found', code: 'not_found' } }
    const e404 = await refusal(() => new ShataleClient(url, 'sk_sandbox_x').createSandboxUser('u1', 'agt_1'))
    expect(e404.code).toBe('not_found')
    expect(e404.suggested_fix).toContain('nothing in your request is wrong')

    answer = { status: 400, body: { error: 'bad amount', code: 'invalid_request' } }
    const e400 = await refusal(() => new ShataleClient(url, 'sk_sandbox_x').requestPurchase(purchase))
    expect(e400.message).toBe('API request failed (HTTP 400).')
  })
})
