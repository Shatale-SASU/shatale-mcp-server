import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { cardCredentials, checkoutIdentity, shippingAddress } from '../fixtures/api-response-shapes'

export interface CapturedRequest {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
  authorization?: string
}

/**
 * Deterministic stand-in for the Shatale API.
 *
 * Lets the MCP server's authenticated/sandbox tools run in CI with no live
 * SHATALE_TEST_KEY: point the server at this server via SHATALE_API_URL
 * (127.0.0.1 is in the server's host allowlist) and a fake `sk_sandbox_` key.
 *
 * Every request is recorded so tests can assert on the exact outbound wire
 * body (e.g. that request_purchase sends merchant_ref + integer amount_cents).
 */
export class MockUpstream {
  private server: Server
  readonly requests: CapturedRequest[] = []

  private constructor(server: Server) {
    this.server = server
  }

  static async start(): Promise<MockUpstream> {
    let mock!: MockUpstream
    const server = createServer((req, res) => mock.handle(req, res))
    mock = new MockUpstream(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return mock
  }

  /** Base URL the MCP server should be pointed at (SHATALE_API_URL). */
  get url(): string {
    const { port } = this.server.address() as AddressInfo
    return `http://127.0.0.1:${port}`
  }

  /** Most recent captured request for a given METHOD + path prefix. */
  lastRequest(method: string, pathPrefix: string): CapturedRequest | undefined {
    for (let i = this.requests.length - 1; i >= 0; i--) {
      const r = this.requests[i]
      if (r.method === method && r.path.startsWith(pathPrefix)) return r
    }
    return undefined
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()))
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString()
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      let body: unknown
      try {
        body = raw ? JSON.parse(raw) : undefined
      } catch {
        body = raw
      }
      this.requests.push({
        method: req.method ?? 'GET',
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        body,
        authorization: req.headers['authorization'] as string | undefined,
      })
      const { status, payload } = MockUpstream.route(req.method ?? 'GET', u.pathname)
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  }

  /** Canned, deterministic responses keyed by METHOD + path shape. */
  private static route(method: string, path: string): { status: number; payload: unknown } {
    const ok = (payload: unknown) => ({ status: 200, payload })

    if (method === 'GET' && path === '/v1/mcc-codes') {
      return ok({ codes: [{ code: 5732, description: 'Electronics Stores', category: 'retail' }] })
    }
    if (method === 'GET' && path.startsWith('/v1/merchants/catalog/')) {
      return ok({ id: path.split('/').pop(), name: 'Mock Merchant', mcc: 5732, country: 'US' })
    }
    if (method === 'GET' && path === '/v1/merchants/catalog') {
      return ok({ merchants: [{ id: 'mock-merchant', name: 'Mock Merchant', country: 'US' }] })
    }
    if (method === 'POST' && path === '/v1/purchases') {
      return ok({ purchase_id: 'pur_mock_1', status: 'pending' })
    }
    // Ordered BEFORE the generic /v1/purchases/ read: that branch's startsWith would swallow
    // this path and answer with a purchase-shaped body, so a checkout fixture would pin a route
    // the tool never actually distinguishes.
    if (method === 'GET' && /\/v1\/purchases\/[^/]+\/checkout-identity$/.test(path)) {
      // ⚠️ IN THE API'S OWN NAMES, FROM ONE PLACE (SHAT-3023). This branch used to answer
      // `address_line1` with no city or postal code — a shape shatale-api never sends — and every
      // test that read it was green, because the tools passed the half through unread. The shape now
      // comes from tests/fixtures/api-response-shapes.ts, which cites the producer by sha and line.
      return ok(checkoutIdentity())
    }
    // Ordered BEFORE the generic /v1/purchases/ read, for the reason the checkout-identity branch
    // above already records: that branch's startsWith would swallow this path and answer with a
    // purchase-shaped body, so the reveal would look successful while returning no card at all.
    //
    // ⚠️ THE VALUES ARE SENTINELS, NOT A CARD. The PAN here carries no digits on purpose: a
    // PAN-shaped literal in a fixture is a PAN-shaped literal in the repository, and the scanners
    // that exist for exactly that reason cannot tell a fixture from a leak. What the test needs is
    // not a realistic number — it is a value it can recognise AFTER the redaction layer has had its
    // chance, which is what makes "the allowlisted path was used" observable.
    //
    // 🔴 AND THE NAMES ARE THE API'S (SHAT-3023). This branch answered `card_number / expiry_month /
    // expiry_year / cardholder_name` for the whole life of reveal_card; shatale-api answers
    // `pan / cvv / exp_month / exp_year / last4`. The PCI scrub knew the mock's name and not the
    // API's, so the suite proved a boundary for a field that never arrives.
    if (method === 'GET' && /\/v1\/purchases\/[^/]+\/card-credentials$/.test(path)) {
      return ok(cardCredentials())
    }
    // Ordered BEFORE the generic read for the same reason as the two branches above (SHAT-6291).
    if (method === 'GET' && /\/v1\/purchases\/[^/]+\/shipping-address$/.test(path)) {
      return ok(shippingAddress(path.split('/')[3]))
    }
    if (method === 'GET' && path.startsWith('/v1/purchases/')) {
      return ok({ purchase_id: path.split('/').pop(), status: 'pending' })
    }
    if (method === 'DELETE' && path.startsWith('/v1/purchases/')) {
      return ok({ purchase_id: path.split('/').pop(), status: 'cancelled' })
    }
    if (method === 'GET' && path.startsWith('/v1/credentials/') && path.endsWith('/emails')) {
      return ok({
        emails: [
          { id: '01EMAIL00000000000000000AA', from: 'noreply@namecheap.com', subject: 'Verify your email', body_text: 'Your verification code is 483920', received_at: '2026-07-30T09:00:00Z' },
        ],
      })
    }
    if (method === 'POST' && path === '/v1/credentials') {
      return ok({ credential_id: 'cred_mock_1', status: 'issued' })
    }
    if (method === 'GET' && path.startsWith('/v1/credentials/')) {
      return ok({ credential_id: path.split('/').pop(), status: 'issued' })
    }
    // SHAT-5075: the onboarding funnel is gone from the real API (SHAT-4435), and this is what it
    // answers on every method of /v1/onboarding/*: a 404 tombstone, body copied from
    // shatale-api apps/api/onboarding_tombstone.go. This used to answer 200 with a session, which
    // made a removed route look alive to anything that still called it.
    if (path.startsWith('/v1/onboarding/')) {
      return {
        status: 404,
        payload: {
          code: 'onboarding_funnel_disabled',
          error: 'this is not the entrance: the onboarding funnel is switched off',
          suggested_fix: 'use the enrollment funnel: /v1/enrollment/{token}/send-code, /verify-code, /complete',
        },
      }
    }
    // An agent as the API returns it from POST /v1/sandbox/agents (201), environment always sandbox.
    if (method === 'POST' && path === '/v1/sandbox/agents') {
      return {
        status: 201,
        payload: {
          id: 'agt_fixture_new',
          publisher_id: 'pub_fixture_1',
          name: 'Fixture agent',
          description: '',
          status: 'active',
          environment: 'sandbox',
          metadata: {},
          created_at: '2026-12-05T00:00:00Z',
          updated_at: '2026-12-05T00:00:00Z',
        },
      }
    }
    if (method === 'POST' && path === '/v1/sandbox/authorizations') {
      return ok({ decision: 'approved', explanation: 'all_rules_passed', sandbox: true })
    }
    // Ordered BEFORE the onboarding branch: `/v1/sandbox/users` is a different route from
    // `/v1/sandbox/users/{id}/onboarding`, and a startsWith would swallow it.
    if (method === 'POST' && path === '/v1/sandbox/users') {
      return ok({ user_id: 'usr_fixture_new', agent_id: 'agt_fixture_1', delegation_id: 'dlg_fixture_1', onboarded: true, is_sandbox: true })
    }
    if (method === 'POST' && /\/v1\/sandbox\/users\/[^/]+\/onboarding$/.test(path)) {
      return ok({ status: 'onboarded' })
    }
    if (method === 'POST' && /\/v1\/sandbox\/purchases\/[^/]+\/approve$/.test(path)) {
      return ok({ status: 'approved' })
    }
    return { status: 404, payload: { error: 'not_found', path } }
  }
}
