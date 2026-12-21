// sandbox_create_agent, and the refusal for an agent that does not exist.
//
// Before this tool, sandbox_create_user required an agent_id and no tool here created one, so an
// agent working alone either stopped or invented an id. An invented id then met two wrong answers:
// POST /v1/sandbox/users said 404 and the agent was told «nothing in your request is wrong», and
// POST /v1/purchases said 400 and the agent was told «API request failed (HTTP 400)». The API names
// this refusal with the code agent_not_found; it is forwarded, so both paths now say «agent does not
// exist» with advice that fits the key.
//
// These cases run the BUILT server over stdio against a scripted upstream, and assert on the wire and
// on what the agent is handed. The upstream is local to this file because each case chooses the
// status and body.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpTestClient } from '../harness/mcpClient'
import { rosterByMode } from '../harness/toolRoster.js'
import { deriveOperationKey } from '../../src/client.js'

type Seen = { method: string; path: string; body: unknown }
type Answer = { status: number; body: unknown }

const AGENT = {
  id: 'agt_created_1',
  publisher_id: 'pub_1',
  name: 'Test shopper',
  description: 'tries the sandbox',
  status: 'active',
  environment: 'sandbox',
  metadata: {},
  created_at: '2026-12-05T00:00:00Z',
  updated_at: '2026-12-05T00:00:00Z',
}

// The API's bodies for an agent_id that names no agent of this publisher: writeErrorCode with the
// domain code. The prose in `error` is the API's and is never carried to the agent.
const AGENT_NOT_FOUND_404 = {
  error: 'agent not found',
  code: 'agent_not_found',
  suggested_fix: 'server-side advice that must not reach the agent',
  request_id: 'req_agent_404',
}
const AGENT_NOT_FOUND_400 = {
  error: 'agent does not exist in your sandbox environment — server prose that must not reach the agent',
  code: 'agent_not_found',
  suggested_fix: 'server-side advice that must not reach the agent',
  request_id: 'req_agent_400',
}

const SANDBOX_FIX = 'Create the agent first with sandbox_create_agent, then pass its id here.'
const NOT_EXIST = 'agent does not exist'
const ROUTE_404_FIX =
  'This route is not available on the connected deployment — nothing in your request is wrong. Check SHATALE_API_URL points at the right environment, and that the feature is released there.'

function errorOf(result: { content: Array<{ text: string }>; isError?: boolean }): {
  code: string
  message: string
  suggested_fix: string
  request_id?: string
} {
  expect(result.isError).toBe(true)
  return JSON.parse(result.content[0].text).error
}

describe('sandbox_create_agent and the agent_not_found refusal', () => {
  let server: Server
  let url = ''
  const seen: Seen[] = []
  const answers = new Map<string, Answer>()
  let client: McpTestClient

  const last = (method: string, path: string): Seen | undefined =>
    [...seen].reverse().find((r) => r.method === method && r.path === path)

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        const raw = Buffer.concat(chunks).toString()
        seen.push({ method: req.method ?? 'GET', path: u.pathname, body: raw ? JSON.parse(raw) : undefined })
        const answer = answers.get(`${req.method} ${u.pathname}`) ?? { status: 404, body: { error: 'no such route' } }
        res.writeHead(answer.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    client = new McpTestClient({ SHATALE_API_KEY: 'sk_sandbox_mock', SHATALE_API_URL: url }, 'sandbox-create-agent')
    await client.initialize()
  })

  afterAll(async () => {
    client.close()
    await new Promise<void>((r) => server.close(() => r()))
  })

  beforeEach(() => {
    answers.clear()
    seen.length = 0
  })

  test('is offered to a sandbox key and to no other mode, and is not marked read-only', async () => {
    expect(await rosterByMode('sandbox')).toContain('sandbox_create_agent')
    for (const mode of ['guest', 'live', 'live+money']) {
      expect(await rosterByMode(mode), mode).not.toContain('sandbox_create_agent')
    }
    const listed = (await client.send('tools/list')).result?.tools as Array<{
      name: string
      title?: string
      annotations?: { readOnlyHint?: unknown }
    }>
    const tool = listed.find((t) => t.name === 'sandbox_create_agent')
    expect(tool?.title).toBe('Creates a sandbox test agent.')
    // false, stated: the tool creates an agent.
    expect(tool?.annotations?.readOnlyHint).toBe(false)
    // Positive control on the same instrument: a tool approved as read-only does carry true.
    expect(listed.find((t) => t.name === 'sandbox_simulate_authorization')?.annotations?.readOnlyHint).toBe(true)
  })

  test('sandbox_create_user names sandbox_create_agent instead of saying no tool creates an agent', async () => {
    const listed = (await client.send('tools/list')).result?.tools as Array<{
      name: string
      description: string
      inputSchema: { properties: Record<string, { description: string }> }
    }>
    const user = listed.find((t) => t.name === 'sandbox_create_user')!
    expect(user.description).toContain('agent_id is an id returned by sandbox_create_agent.')
    expect(user.description).not.toContain('NO TOOL HERE')
    expect(user.inputSchema.properties.agent_id.description).toBe(
      'The id of an agent: in the sandbox, one you created with sandbox_create_agent or in the ' +
        'publisher console. Ask for it or create it; do not invent one.',
    )
  })

  test('sends name, description and a key derived from both to POST /v1/sandbox/agents, and returns the agent', async () => {
    answers.set('POST /v1/sandbox/agents', { status: 201, body: AGENT })
    const result = await client.callTool('sandbox_create_agent', { name: 'Test shopper', description: 'tries the sandbox' })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.content[0].text).id).toBe('agt_created_1')
    const sent = last('POST', '/v1/sandbox/agents')
    expect(sent?.body).toEqual({
      name: 'Test shopper',
      description: 'tries the sandbox',
      idempotency_key: deriveOperationKey('sandbox_create_agent', 'Test shopper', 'tries the sandbox'),
    })
  })

  test('the key: the same call twice is one key; another description is another key', async () => {
    answers.set('POST /v1/sandbox/agents', { status: 201, body: AGENT })
    await client.callTool('sandbox_create_agent', { name: 'Same', description: 'one' })
    await client.callTool('sandbox_create_agent', { name: 'Same', description: 'one' })
    await client.callTool('sandbox_create_agent', { name: 'Same', description: 'two' })
    await client.callTool('sandbox_create_agent', { name: 'Same' })
    const keys = seen
      .filter((r) => r.path === '/v1/sandbox/agents')
      .map((r) => (r.body as { idempotency_key: string }).idempotency_key)
    expect(keys).toHaveLength(4)
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
    expect(keys[3]).not.toBe(keys[0])
    expect(keys[3]).not.toBe(keys[2])
    // Without a description the field is not sent, and the key is the one for an empty description.
    const bare = seen.filter((r) => r.path === '/v1/sandbox/agents')[3].body as Record<string, unknown>
    expect(bare).not.toHaveProperty('description')
    expect(bare.idempotency_key).toBe(deriveOperationKey('sandbox_create_agent', 'Same', ''))
  })

  test('refuses a missing name or a non-string description before any request', async () => {
    for (const args of [{}, { name: '   ' }, { name: 'ok', description: 5 }]) {
      const result = await client.callTool('sandbox_create_agent', args)
      expect(result.isError, JSON.stringify(args)).toBe(true)
      expect(result.content[0].text).toContain('No request was sent')
    }
    expect(seen.filter((r) => r.path === '/v1/sandbox/agents')).toEqual([])
  })

  test('sandbox_create_user with an agent that does not exist: «agent does not exist», not «nothing in your request is wrong»', async () => {
    answers.set('POST /v1/sandbox/users', { status: 404, body: AGENT_NOT_FOUND_404 })
    const error = errorOf(await client.callTool('sandbox_create_user', { user_id: 'u1', agent_id: 'agt_invented' }))
    expect(error).toEqual({
      code: 'agent_not_found',
      message: NOT_EXIST,
      suggested_fix: SANDBOX_FIX,
      request_id: 'req_agent_404',
    })
    expect(JSON.stringify(error)).not.toContain('nothing in your request is wrong')
    expect(JSON.stringify(error)).not.toContain('server-side advice')
  })

  test('request_purchase with an agent that does not exist: «agent does not exist», not «API request failed (HTTP 400)»', async () => {
    answers.set('POST /v1/purchases', { status: 400, body: AGENT_NOT_FOUND_400 })
    const error = errorOf(
      await client.callTool('request_purchase', {
        publisher_user_id: 'u1',
        agent_id: 'agt_invented',
        merchant: 'shop.example',
        amount: 10,
        currency: 'EUR',
        description: 'a test purchase',
      }),
    )
    expect(error).toEqual({
      code: 'agent_not_found',
      message: NOT_EXIST,
      suggested_fix: SANDBOX_FIX,
      request_id: 'req_agent_400',
      // SHAT-9503: the key this client sent, so the agent can repeat under it.
      idempotency_key: expect.stringMatching(/^mcp-[0-9a-f]{32}$/),
    })
    expect(JSON.stringify(error)).not.toContain('HTTP 400')
    expect(JSON.stringify(error)).not.toContain('server prose')
  })

  test('CONTROL: a 404 on the same route WITHOUT the code still gets the route answer', async () => {
    // A deployment that does not serve the route answers 404 with no agent_not_found; for that one
    // «nothing in your request is wrong» is true, and it must stay.
    answers.set('POST /v1/sandbox/users', { status: 404, body: { error: 'not found', code: 'not_found' } })
    const error = errorOf(await client.callTool('sandbox_create_user', { user_id: 'u1', agent_id: 'agt_1' }))
    expect(error.code).toBe('not_found')
    expect(error.suggested_fix).toBe(ROUTE_404_FIX)
    expect(error.message).not.toContain(NOT_EXIST)
  })

  test('CONTROL: another 400 on request_purchase is not called an agent refusal', async () => {
    answers.set('POST /v1/purchases', { status: 400, body: { error: 'amount_cents must be positive', code: 'invalid_request' } })
    const error = errorOf(
      await client.callTool('request_purchase', {
        publisher_user_id: 'u1',
        agent_id: 'agt_1',
        merchant: 'shop.example',
        amount: 10,
        currency: 'EUR',
        description: 'a test purchase',
      }),
    )
    expect(error.message).toBe('API request failed (HTTP 400).')
    expect(error.code).not.toBe('agent_not_found')
  })
})
