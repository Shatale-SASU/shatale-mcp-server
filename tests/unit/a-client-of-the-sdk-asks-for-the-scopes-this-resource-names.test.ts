import { describe, test, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { createHostedHandler, RESOURCE_SCOPES } from '../../src/hosted/transport'
import { headerSecretIdentity } from '../../src/hosted/service-identity'

/**
 * 🔴 SHAT-9272. A client of the MCP TypeScript SDK asks the authorization server for the scopes THIS resource names.
 *
 * The SDK picks the scope of its authorization request from the 401's `scope`, then from the protected-resource
 * metadata's `scopes_supported`, then from its own client metadata — and never from the authorization server's
 * `scopes_supported`. While this server named no scopes, such a client (OpenClaw 2026.12.11, measured on the stand
 * 15.12.2026) sent /oauth/authorize no scope at all, and the API refused it 400 invalid_scope before the person saw a
 * consent page.
 *
 * Oracle: the authorization URL the REAL SDK builds (its own `auth()`), against this server's real handler. The
 * authorization server here lists its scopes too, as the API does, so the test shows the SDK does not read them.
 */

const PUBLIC = 'https://mcp.example.test'
const AS = 'https://api.example.test'

let http: Server | undefined
afterEach(() => new Promise<void>((r) => (http ? http.close(() => r()) : r())))

async function hostedPort(): Promise<number> {
  const handler = createHostedHandler({
    publicUrl: PUBLIC,
    resourceMetadataUrl: `${PUBLIC}/.well-known/oauth-protected-resource`,
    authorizationServer: AS,
    apiBase: 'http://127.0.0.1:9',
    identity: headerSecretIdentity('svc_unit_identity_0123456789abcdefghijkl'),
    apiFetch: fetch,
    log: () => {},
  })
  http = createServer((req, res) => void handler(req, res))
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r))
  return (http.address() as AddressInfo).port
}

/** The network the SDK sees: this resource at its public URL, and an authorization server shaped like the API's. */
function network(port: number): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin === PUBLIC) {
      return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init)
    }
    if (url.origin === AS && url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: AS,
        authorization_endpoint: `${AS}/oauth/authorize`,
        token_endpoint: `${AS}/oauth/token`,
        registration_endpoint: `${AS}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['purchases:write', 'agents:read', 'credentials:write', 'agent_subscriptions:read'],
      })
    }
    if (url.origin === AS && url.pathname === '/oauth/register') {
      const body = JSON.parse(String(init?.body ?? '{}'))
      return Response.json({ ...body, client_id: 'dcr_unit_client' }, { status: 201 })
    }
    return new Response('not found', { status: 404 })
  }
}

/** A client like OpenClaw's: no scope of its own, no client id of its own — it registers, then sends the person on. */
function clientWithoutAScope(): OAuthClientProvider & { sentTo?: URL } {
  let info: unknown
  let verifier = ''
  const p: OAuthClientProvider & { sentTo?: URL } = {
    get redirectUrl() {
      return 'http://127.0.0.1:18789/oauth/mcp/callback'
    },
    get clientMetadata() {
      return {
        client_name: 'Unit client',
        redirect_uris: ['http://127.0.0.1:18789/oauth/mcp/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }
    },
    clientInformation: () => info as never,
    saveClientInformation: (i) => {
      info = i
    },
    tokens: () => undefined,
    saveTokens: () => {},
    redirectToAuthorization: (url) => {
      p.sentTo = url
    },
    saveCodeVerifier: (v) => {
      verifier = v
    },
    codeVerifier: () => verifier,
  }
  return p
}

describe('🔴 SHAT-9272: a client of the MCP SDK asks for the scopes this resource names', () => {
  test('the protected-resource metadata names the four scopes, in the API\'s order, and none names the card', async () => {
    const port = await hostedPort()
    const a = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`)
    expect(a.status).toBe(200)
    const prm = await a.json()
    expect(prm.scopes_supported).toEqual(['purchases:write', 'agents:read', 'credentials:write', 'agent_subscriptions:read'])
    expect(prm.scopes_supported).toEqual([...RESOURCE_SCOPES])
    for (const s of prm.scopes_supported as string[]) {
      // RFC 6749 §3.3 scope-token, and no word about the card number itself.
      expect(s, s).toMatch(/^[\x21\x23-\x5B\x5D-\x7E]+$/)
      expect(s, s).not.toMatch(/card|pan|reveal/i)
    }
  })

  test('the SDK\'s own auth() sends the person to /oauth/authorize WITH those scopes — not with none', async () => {
    const port = await hostedPort()
    const client = clientWithoutAScope()
    const result = await auth(client, { serverUrl: `${PUBLIC}/`, fetchFn: network(port) })
    expect(result).toBe('REDIRECT')
    const sent = client.sentTo
    expect(sent, 'positive control: the SDK reached the authorization step').toBeDefined()
    expect(`${sent!.origin}${sent!.pathname}`).toBe(`${AS}/oauth/authorize`)
    expect(sent!.searchParams.get('client_id')).toBe('dcr_unit_client')
    expect(sent!.searchParams.get('scope')).toBe('purchases:write agents:read credentials:write agent_subscriptions:read')
  })

  test('the 401 still carries no scope of this server\'s own — the metadata names them, the API judges them', async () => {
    const port = await hostedPort()
    const a = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(a.status).toBe(401)
    expect(a.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`)
  })
})
