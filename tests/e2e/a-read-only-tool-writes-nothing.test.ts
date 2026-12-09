import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { McpTestClient } from '../harness/mcpClient'
import { MockUpstream, type CapturedRequest } from '../harness/mockUpstream'
import { SANDBOX_TEST_CARDS } from '../../src/tools/sandbox.js'

/**
 * A tool that says readOnlyHint: true writes nothing to the API.
 *
 * WHY. A client that trusts the server less (Hermes with `trust: untrusted`) runs a tool marked
 * readOnlyHint: true WITHOUT asking the person. So the hint is a promise the client acts on: if a
 * hinted tool ever sends a write, that write happens with nobody asked. Which tools may carry the
 * hint is a separate rule (tests/unit/read-only-hint-only-where-approved.test.ts); this test holds
 * the other half — that a hinted tool, called, sends no POST, PUT, PATCH or DELETE.
 *
 * HOW. The census is taken from what the RUNNING server advertises (tools/list), not from a list
 * kept here: a tool that gains the hint tomorrow is called here tomorrow, and if it has no call
 * below the test says so instead of skipping it. Each hinted tool is called against the mock API,
 * and every request it sends is recorded.
 *
 * THE ONE NAMED EXCEPTION. sandbox_simulate_authorization asks the policy engine about an imagined
 * authorization with POST /v1/sandbox/authorizations. The API's handler only reads (the agent, its
 * delegation, its skills) and answers; it records no purchase, no ledger entry, no outbox row and
 * moves no money — which is also what the tool tells the agent. A POST is the verb, not a write.
 * Any other non-GET from a hinted tool fails.
 *
 * THE CONTROL. request_purchase, which carries no hint, is called the same way and must be seen
 * sending its POST: a census that cannot see a write proves nothing about the tools it passes.
 */

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Non-GET requests a hinted tool may send because they change nothing (see above). */
const SIDE_EFFECT_FREE: Array<[method: string, path: string]> = [['POST', '/v1/sandbox/authorizations']]

const AGENT = '01HZXAGENT0000000000000001'

/** One valid call for every tool that may carry the hint. A hinted tool missing here fails. */
const CALLS: Record<string, Record<string, unknown>> = {
  explain_shatale: {},
  list_capabilities: {},
  list_mcc_codes: { query: 'software' },
  search_merchants: { query: 'stripe' },
  get_merchant_details: { merchant_id: 'mrc_mock_1' },
  generate_policy_template: { use_case: 'buy software subscriptions', monthly_budget: 200 },
  simulate_purchase_flow: { merchant: 'shop.example.com', amount: 20, currency: 'EUR', description: 'a test item' },
  sandbox_simulate_authorization: {
    agent_id: AGENT,
    amount: 20,
    currency: 'EUR',
    mcc: '5734',
    merchant_name: 'Example Shop',
    card_number: SANDBOX_TEST_CARDS[0],
  },
}

type Listed = { name: string; annotations?: { readOnlyHint?: unknown } }

const writesIn = (requests: CapturedRequest[]) =>
  requests.filter(
    (r) => WRITES.has(r.method) && !SIDE_EFFECT_FREE.some(([m, p]) => m === r.method && r.path === p),
  )

describe('a tool marked readOnlyHint: true sends no write to the API', () => {
  let mock: MockUpstream
  let client: McpTestClient
  let hinted: string[] = []

  beforeAll(async () => {
    mock = await MockUpstream.start()
    client = new McpTestClient({ SHATALE_API_KEY: 'sk_sandbox_mock', SHATALE_API_URL: mock.url }, 'read-only-writes-nothing')
    await client.initialize()
    const res = await client.send('tools/list', {})
    const tools = res?.result?.tools as Listed[] | undefined
    if (!tools || tools.length === 0) throw new Error('the server advertised no tools — nothing was measured')
    hinted = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort()
  }, 60_000)

  afterAll(async () => {
    client.close()
    await mock.close()
  })

  it('the census is not empty', () => {
    expect(hinted.length, 'no tool carries readOnlyHint: true — the census below measures nothing').toBeGreaterThan(0)
  })

  it('every hinted tool has a call in this test', () => {
    const missing = hinted.filter((name) => !(name in CALLS))
    expect(missing, 'a tool gained readOnlyHint: true — add one valid call for it to CALLS').toEqual([])
  })

  it('no hinted tool sends POST, PUT, PATCH or DELETE (save the named side-effect-free one)', async () => {
    const offenders: string[] = []
    for (const name of hinted) {
      if (!(name in CALLS)) continue
      mock.requests.length = 0
      await client.callTool(name, CALLS[name])
      for (const r of writesIn(mock.requests)) offenders.push(`${name}: ${r.method} ${r.path}`)
    }
    expect(offenders, 'a tool the client may run without asking the person sent a write').toEqual([])
  }, 60_000)

  it('control: the census sees request_purchase send its POST', async () => {
    mock.requests.length = 0
    await client.callTool('request_purchase', {
      agent_id: AGENT,
      publisher_user_id: 'buyer@example.test',
      merchant: 'shop.example.com',
      amount: 20,
      currency: 'EUR',
      description: 'a test item',
    })
    const seen = writesIn(mock.requests).map((r) => `${r.method} ${r.path}`)
    expect(seen, 'the census did not see the write of a tool that writes — it can see nothing').toContain('POST /v1/purchases')
  })
})
