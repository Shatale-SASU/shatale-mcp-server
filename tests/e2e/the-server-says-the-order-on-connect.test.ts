import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { McpTestClient } from '../harness/mcpClient'
import { MockUpstream } from '../harness/mockUpstream'
import {
  HostedApi, freePort, hostedEnv, listTools, makeTestCert, mcpCall, rpcResult, startHostedProcess,
  type HostedProcess, type TestCert,
} from '../harness/hostedServer'

/**
 * SHAT-9099 — the server says the order of a purchase when the agent connects (`instructions` in the answer to
 * `initialize`), and request_purchase begins with it: on the hosted server and on stdio with a key that serves the
 * purchase tools. Guest mode serves none of them, so it is told neither. Measured on the BUILT server, over the
 * transports a client uses.
 */

const INSTRUCTIONS =
  "Use Shatale to buy things for the person. Order: 1) request_purchase with the shop, the amount, the currency and what it is for. 2) If it needs approval, call await_purchase_approval and keep calling it until the answer changes. The person answers in Shatale, so don't ask them to write to you. 3) Fill the shop's form with get_checkout_customer (name and email of the person), get_checkout_cardholder (cardholder and billing address) and, if something is delivered, get_shipping_address. Don't ask the person for what Shatale gives you. 4) Check that the total and any monthly option match what the person asked for. If you can't type a card number into the payment form, don't call reveal_card. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with cancel_purchase, which releases the hold. 5) reveal_card, then pay once. After that the status can stay payment_ready until the shop collects the money: don't pay again. Never write the card details in a message. 6) If the shop shows an error, stop, call get_purchase_status and tell the person. Don't pay again or start a new purchase unless they ask."
const ORDER =
  "Start here to buy something for the person. A purchase goes: request_purchase → await_purchase_approval (the person answers in the Shatale app) → the shop's form from get_checkout_customer and get_checkout_cardholder → the total checked → reveal_card → one payment. If you can't type a card number into the payment form, don't call reveal_card. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with cancel_purchase, which releases the hold. After a shop error the payment may already have gone through, and paying again would charge twice; get_purchase_status shows where the purchase stands. "
const ALREADY_AGREED =
  ' The person agreed to share these with the shop when they connected you. Fields not returned here were not shared and can only come from the person.'

type Listed = { name: string; description: string }
const INIT_PARAMS = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-harness', version: '1.0.0' } }

describe('stdio with a sandbox key', () => {
  let mock: MockUpstream
  let client: McpTestClient
  let init: any
  let tools: Listed[]

  beforeAll(async () => {
    mock = await MockUpstream.start()
    client = new McpTestClient({ SHATALE_API_KEY: 'sk_sandbox_mock', SHATALE_API_URL: mock.url }, 'order-on-connect-sandbox')
    init = await client.initialize()
    tools = (await client.send('tools/list', {})).result.tools
  })

  afterAll(async () => {
    client?.close()
    await mock?.close()
  })

  test('initialize carries the instructions, byte for byte', () => {
    expect(init.result.instructions).toBe(INSTRUCTIONS)
  })

  test('request_purchase begins with the order; get_checkout_customer claims no consent', () => {
    expect(tools.find((t) => t.name === 'request_purchase')!.description.startsWith(ORDER)).toBe(true)
    expect(tools.find((t) => t.name === 'get_checkout_customer')!.description).not.toContain(ALREADY_AGREED)
  })
})

describe('stdio in guest mode', () => {
  let client: McpTestClient
  let init: any
  let tools: Listed[]

  beforeAll(async () => {
    client = new McpTestClient({ SHATALE_API_KEY: '' }, 'order-on-connect-guest')
    init = await client.initialize()
    tools = (await client.send('tools/list', {})).result.tools
  })

  afterAll(() => client?.close())

  test('no instructions: guest mode serves none of the tools they name', () => {
    expect(init.result).toBeDefined()
    expect(init.result).not.toHaveProperty('instructions')
  })

  test('no tool carries the order', () => {
    expect(tools.length).toBeGreaterThan(0)
    for (const t of tools) expect(t.description, t.name).not.toContain('A purchase goes:')
  })
})

describe('the hosted server', () => {
  let cert: TestCert
  let api: HostedApi
  let hosted: HostedProcess

  beforeAll(async () => {
    cert = makeTestCert()
    api = await HostedApi.start()
    const port = await freePort()
    hosted = await startHostedProcess(hostedEnv(cert, api.url, port), port)
  }, 30_000)

  afterAll(async () => {
    await hosted?.stop()
    await api?.close()
  })

  test('initialize carries the instructions, byte for byte', async () => {
    const a = await mcpCall(hosted.port, cert, 'sp_at_order_on_connect', { jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS })
    expect(a.status).toBe(200)
    expect(rpcResult(a).result.instructions).toBe(INSTRUCTIONS)
  })

  test('request_purchase begins with the order; get_checkout_customer says the person already agreed', async () => {
    const a = await mcpCall(hosted.port, cert, 'sp_at_order_on_connect', listTools())
    const tools: Listed[] = rpcResult(a).result.tools
    expect(tools.find((t) => t.name === 'request_purchase')!.description.startsWith(ORDER)).toBe(true)
    expect(tools.find((t) => t.name === 'get_checkout_customer')!.description.endsWith(ALREADY_AGREED)).toBe(true)
  })
})
