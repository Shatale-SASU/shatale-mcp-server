import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { request as httpRequest } from 'node:http'
import { connect as tlsConnect } from 'node:tls'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  AUTHORIZATION_SERVER, HostedApi, PUBLIC_URL, RESOURCE_METADATA_URL, SERVICE_IDENTITY, freePort, hostedEnv, httpsCall,
  listTools, makeTestCert, mcpCall, rpcResult, runToExit, startHostedProcess, toolCall,
  type HostedProcess, type HttpsAnswer, type TestCert,
} from '../harness/hostedServer'
import { CARD, SPELLINGS, carriesTheCard } from '../harness/panSpellings'
import { NEXT_STEP_DONT_LET_THE_CARD_BE_SAVED } from '../../src/tools/reveal.js'

/**
 * THE HOSTED SERVER, as a real process over real TLS.
 *
 * A resource server that relays the person's token; TLS to the process and no key; no caller value written, with
 * the canary over every argument; a client per request; a number split across two path segments. The API stand-in records what the hosted server relays; nothing here talks to a real Shatale.
 */

let cert: TestCert
let api: HostedApi
let hosted: HostedProcess
/** Every answer the hosted server gave, kept for the canary (its error bodies are one of the places it reads). */
const answers: HttpsAnswer[] = []

async function call(token: string | undefined, message: unknown): Promise<HttpsAnswer> {
  const a = await mcpCall(hosted.port, cert, token, message)
  answers.push(a)
  return a
}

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

beforeEach(() => {
  api.requests.length = 0
  api.answer = (r) => ({ status: 200, body: { purchase_id: r.path.split('/')[3] ?? 'pur_x', status: 'pending' } })
})

describe('hosted mode: a resource server that asks for a person\'s token', () => {
  test('a request without a token is 401 and names where the metadata is — and no scope', async () => {
    const a = await call(undefined, listTools())
    expect(a.status).toBe(401)
    expect(a.headers['www-authenticate']).toBe(`Bearer resource_metadata="${RESOURCE_METADATA_URL}"`)
    expect(String(a.headers['www-authenticate'])).not.toMatch(/scope=/)
    expect(api.requests).toEqual([])
  })

  test('the protected-resource metadata names this resource and the Shatale authorization server', async () => {
    const a = await httpsCall(hosted.port, cert, { path: '/.well-known/oauth-protected-resource' })
    expect(a.status).toBe(200)
    // Exactly these fields. scopes_supported since SHAT-9272: an MCP-SDK client takes its scope from here, never from
    // the authorization server's list — the same four words the API grants, none naming the card number.
    expect(JSON.parse(a.text)).toEqual({
      resource: PUBLIC_URL,
      authorization_servers: [AUTHORIZATION_SERVER],
      scopes_supported: ['purchases:write', 'agents:read', 'credentials:write', 'agent_subscriptions:read'],
      bearer_methods_supported: ['header'],
    })
  })

  test('a token that is not a person\'s is 401 invalid_token, and nothing is relayed', async () => {
    for (const token of ['sk_live_0000000000000000', 'sk_sandbox_0000000000000000', 'sp_rt_refresh', 'nonsense']) {
      const a = await call(token, listTools())
      expect(a.status, token).toBe(401)
      expect(a.headers['www-authenticate'], token).toBe(
        `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`,
      )
    }
    expect(api.requests).toEqual([])
  })

  test('/healthz answers over the same TLS listener, without a token', async () => {
    const a = await httpsCall(hosted.port, cert, { path: '/healthz' })
    expect(a.status).toBe(200)
    expect(JSON.parse(a.text)).toEqual({ status: 'ok' })
  })

  test('the listener speaks TLS only: a plain HTTP request gets no HTTP answer', async () => {
    const outcome = await new Promise<string>((res) => {
      const req = httpRequest({ host: '127.0.0.1', port: hosted.port, path: '/healthz' }, (r) => res(`answered ${r.statusCode}`))
      req.on('error', (e) => res(`error ${(e as NodeJS.ErrnoException).code ?? 'unknown'}`))
      req.end()
    })
    expect(outcome).toMatch(/^error /)
  })
})

describe('hosted mode: the person\'s token is relayed, never written', () => {
  test('the Bearer goes to the API with the service identity, the hop and the request id', async () => {
    const a = await call('sp_at_person_one', toolCall('get_purchase_status', { purchase_id: 'pur_one' }))
    expect(a.status).toBe(200)
    expect(rpcResult(a).result?.isError).not.toBe(true)
    expect(api.requests).toHaveLength(1)
    const r = api.requests[0]
    expect(r.path).toBe('/v1/purchases/pur_one')
    expect(r.authorization).toBe('Bearer sp_at_person_one')
    expect(r.identity).toBe(SERVICE_IDENTITY)
    expect(r.via).toBe('mcp')
    expect(r.requestId).toBe(a.headers['x-request-id'])
    // The person is the grant's: nothing names one.
    expect(r.query).toEqual({})
    expect(hosted.stdout() + hosted.stderr()).not.toContain('sp_at_person_one')
    expect(hosted.stdout() + hosted.stderr()).not.toContain(SERVICE_IDENTITY)
  })

  test('the roster offers no person or agent field, and a call that sends one is refused before anything is relayed', async () => {
    const a = await call('sp_at_person_one', listTools())
    const tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }> =
      rpcResult(a).result.tools
    expect(tools.length).toBeGreaterThan(5)
    for (const t of tools) {
      expect(Object.keys(t.inputSchema.properties), t.name).not.toContain('publisher_user_id')
      expect(Object.keys(t.inputSchema.properties), t.name).not.toContain('agent_id')
      expect(t.inputSchema.required ?? [], t.name).not.toContain('publisher_user_id')
    }
    const names = tools.map((t) => t.name)
    expect(names).toContain('reveal_card')
    expect(names.filter((n) => n.startsWith('sandbox_'))).toEqual([])

    for (const extra of [{ publisher_user_id: 'someone_else' }, { agent_id: 'agt_other' }]) {
      const r = await call('sp_at_person_one', toolCall('get_purchase_status', { purchase_id: 'pur_one', ...extra }))
      expect(rpcResult(r).result.isError).toBe(true)
    }
    expect(api.requests).toEqual([])
  })

  test('two people\'s concurrent requests never cross: each relayed call carries its own token', async () => {
    // The slow one is A: if anything were shared, B's token would be the one in place when A's call leaves.
    api.answer = (r) => ({
      status: 200,
      body: { purchase_id: r.path.split('/')[3], status: 'pending' },
      delayMs: r.authorization?.includes('_slow_') ? 250 : 5,
    })
    const pairs = Array.from({ length: 8 }, (_, i) => i)
    const results = await Promise.all(
      pairs.flatMap((i) => [
        call(`sp_at_slow_${i}`, toolCall('get_purchase_status', { purchase_id: `pur_slow_${i}` })),
        call(`sp_at_fast_${i}`, toolCall('get_purchase_status', { purchase_id: `pur_fast_${i}` })),
      ]),
    )
    expect(api.requests).toHaveLength(pairs.length * 2)
    for (const r of api.requests) {
      const [, , , id] = r.path.split('/')
      const [, kind, n] = /^pur_(slow|fast)_(\d+)$/.exec(id)!
      expect(r.authorization, id).toBe(`Bearer sp_at_${kind}_${n}`)
    }
    // And each person got the answer to their own call.
    results.forEach((a, k) => {
      const i = Math.floor(k / 2)
      const kind = k % 2 === 0 ? 'slow' : 'fast'
      expect(rpcResult(a).result.content[0].text).toContain(`pur_${kind}_${i}`)
    })
  })
})

describe('hosted mode: no card number is remembered across people', () => {
  test('a number revealed to one person is not held, so it does not rewrite another person\'s answer', async () => {
    api.answer = (r) =>
      r.path.endsWith('/card-credentials')
        ? { status: 200, body: { pan: CARD, cvv: '123', exp_month: '12', exp_year: '2030', last4: CARD.slice(-4) } }
        : { status: 200, body: { purchase_id: 'pur_two', status: 'pending', note: `ref ${CARD}` } }
    const revealed = await call('sp_at_person_one', toolCall('reveal_card', { purchase_id: 'pur_one' }))
    expect(rpcResult(revealed).result.content[0].text).toContain(CARD)
    // SHAT-9168: the hosted road hands the card with the «don't let it be saved» sentence beside it.
    expect(JSON.parse(rpcResult(revealed).result.content[0].text).next_step).toBe(NEXT_STEP_DONT_LET_THE_CARD_BE_SAVED)
    // The stdio server would replace the number here (it remembers what it revealed); the hosted one holds
    // nothing between requests, so the second person's answer is the API's, unchanged.
    const other = await call('sp_at_person_two', toolCall('get_purchase_status', { purchase_id: 'pur_two' }))
    expect(rpcResult(other).result.content[0].text).toContain(`ref ${CARD}`)
  })
})

describe('hosted mode: a request that fails does not end the process', () => {
  test('a client that drops mid-body leaves one class-and-id line, and the server keeps serving', async () => {
    const before = hosted.stderr()
    await new Promise<void>((res, rej) => {
      const socket = tlsConnect({ host: '127.0.0.1', port: hosted.port, ca: cert.cert, servername: 'localhost' }, () => {
        socket.write(
          'POST / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer sp_at_dropping\r\n' +
            `Content-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"jsonrpc":"2.0","params":{"a":"${CARD}"`,
        )
        setTimeout(() => {
          socket.destroy()
          res()
        }, 100)
      })
      socket.on('error', rej)
    })
    // The line comes when the server notices the drop; give it a moment, bounded.
    for (let i = 0; i < 40 && !hosted.stderr().slice(before.length).includes('hosted request failed'); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const added = hosted.stderr().slice(before.length)
    expect(added).toMatch(/^\[shatale-mcp\] hosted request failed: class=[A-Za-z0-9_]+ request_id=[0-9a-f-]{36}\n$/)
    expect(carriesTheCard(added)).toBe(false)
    expect(hosted.proc.exitCode).toBeNull()
    expect((await httpsCall(hosted.port, cert, { path: '/healthz' })).status).toBe(200)
  })
})

describe('hosted mode: the API judges the token, the hosted server relays', () => {
  test('reveal_card without the scope → 403 insufficient_scope with the API\'s scope, never a 401 with a scope', async () => {
    api.answer = () => ({
      status: 403,
      body: { error: 'insufficient_scope' },
      headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="purchase_cards:reveal"' },
    })
    const a = await call('sp_at_app_one', toolCall('reveal_card', { purchase_id: 'pur_one' }))
    expect(a.status).toBe(403)
    expect(a.headers['www-authenticate']).toBe(
      `Bearer error="insufficient_scope", scope="purchase_cards:reveal", resource_metadata="${RESOURCE_METADATA_URL}"`,
    )
    expect(JSON.parse(a.text)).toEqual({ error: 'insufficient_scope' })
    expect(api.requests.map((r) => r.path)).toEqual(['/v1/purchases/pur_one/card-credentials'])
  })

  test('a refusal of the reveal without a step-up challenge stays a tool error', async () => {
    api.answer = () => ({ status: 403, body: { error: 'forbidden' } })
    const a = await call('sp_at_app_two', toolCall('reveal_card', { purchase_id: 'pur_one' }))
    expect(a.status).toBe(200)
    expect(a.headers['www-authenticate']).toBeUndefined()
    expect(rpcResult(a).result.isError).toBe(true)
  })

  test('the API refusing the token → 401 invalid_token with the metadata, and no scope', async () => {
    api.answer = () => ({ status: 401, body: { error: 'unauthorized' } })
    const a = await call('sp_at_revoked_grant', toolCall('get_purchase_status', { purchase_id: 'pur_one' }))
    expect(a.status).toBe(401)
    expect(a.headers['www-authenticate']).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`,
    )
  })

  test('every 401 this server has sent carries no scope', () => {
    const unauthorized = answers.filter((a) => a.status === 401)
    expect(unauthorized.length).toBeGreaterThan(2)
    for (const a of unauthorized) expect(String(a.headers['www-authenticate'])).not.toMatch(/scope=/)
  })
})

describe('hosted mode: the canary — a card number in every argument reaches no log', () => {
  type Tool = { name: string; inputSchema: { properties: Record<string, { type?: string }> } }
  let tools: Tool[]
  const control = { token: 'sp_at_canary_control', purchase: 'pur_canary_control' }

  beforeAll(async () => {
    tools = rpcResult(await call('sp_at_canary', listTools())).result.tools
  })

  /** Valid arguments for a tool, from its own schema, so a planted value is not refused before it travels. */
  function baseline(t: Tool): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(t.inputSchema.properties)) {
      out[k] = v.type === 'number' ? 10 : v.type === 'boolean' ? false : v.type === 'object' ? {} : k === 'currency' || k === 'page_currency' ? 'EUR' : `x_${k}`
    }
    return out
  }

  test('planted in every argument of every tool, in every spelling, and in the API\'s error bodies', async () => {
    // The API answers every relayed call with the number in every field of its error body — and the positive
    // control's reveal with the number itself, which is the one place it may appear.
    api.answer = (r) =>
      r.authorization === `Bearer ${control.token}`
        ? { status: 200, body: { pan: CARD, cvv: '123', exp_month: '12', exp_year: '2030', last4: CARD.slice(-4) } }
        : { status: 500, body: { error: CARD, message: CARD, code: CARD, detail: SPELLINGS[1].text } }

    expect(tools.length).toBeGreaterThan(5)
    let planted = 0
    for (const t of tools) {
      for (const s of SPELLINGS) {
        // Every argument at once…
        const all: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(t.inputSchema.properties)) all[k] = v.type === 'number' ? Number(CARD) : s.text
        await call('sp_at_canary', toolCall(t.name, all))
        planted += 1
        // …each argument alone, the others valid, so a value is not stopped by its neighbour's refusal…
        for (const k of Object.keys(t.inputSchema.properties)) {
          await call('sp_at_canary', toolCall(t.name, { ...baseline(t), [k]: s.text }))
          planted += 1
        }
        // …and the two fields the grant decides, which are refused.
        await call('sp_at_canary', toolCall(t.name, { ...baseline(t), publisher_user_id: s.text, agent_id: s.text }))
        planted += 1
      }
    }
    // A floor, so a loop that ran over nothing cannot pass: every tool, every spelling, every argument.
    const args = tools.reduce((n, t) => n + Object.keys(t.inputSchema.properties).length, 0)
    expect(planted).toBe(SPELLINGS.length * (tools.length * 2 + args))
    // And most of it travelled: a call the server refused before relaying proves less than one it relayed.
    expect(api.requests.length).toBeGreaterThan(tools.length * SPELLINGS.length)
    // The control: the number reaches the caller where it is the product.
    const revealed = await call(control.token, toolCall('reveal_card', { purchase_id: control.purchase }))
    expect(carriesTheCard(rpcResult(revealed).result.content[0].text), 'the reveal must carry the number').toBe(true)

    // The values travelled: the API received calls whose path carries the planted number.
    expect(api.requests.some((r) => carriesTheCard(decodeURIComponent(r.path))), 'nothing planted reached the API').toBe(true)

    // 🔴 THE ASSERTIONS. stdout, stderr, and every answer that is not a tool result (401, 403, 405, 413, 500…).
    expect(carriesTheCard(hosted.stdout()), 'stdout').toBe(false)
    expect(carriesTheCard(hosted.stderr()), 'stderr').toBe(false)
    const errorBodies = answers.filter((a) => a.status >= 400).map((a) => a.text + JSON.stringify(a.headers))
    expect(errorBodies.filter((b) => carriesTheCard(b))).toEqual([])
    // And the server is still serving after all of it.
    expect((await httpsCall(hosted.port, cert, { path: '/healthz' })).status).toBe(200)
  }, 120_000)

  test('the detector sees every planted spelling (or the assertions above would prove nothing)', () => {
    for (const s of SPELLINGS) expect(carriesTheCard(`x ${s.text} y`), s.name).toBe(true)
    expect(carriesTheCard('pur_1 4242 request')).toBe(false)
  })
})

describe('hosted mode: no master key', () => {
  test('no module of the hosted server reads SHATALE_API_KEY except to refuse it', () => {
    const dir = resolve(import.meta.dirname, '../../dist/hosted')
    const readers = readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => readFileSync(join(dir, f), 'utf8').includes('SHATALE_API_KEY'))
    expect(readers).toEqual(['config.js'])
  })
})

describe('hosted mode: the refusals to start', () => {
  let port: number
  let apiUrl: string
  beforeAll(async () => {
    port = await freePort()
    apiUrl = api.url
  })

  /** Start with these differences from a working environment; it must exit 1, say why, and quote nothing. */
  function refuses(extra: Record<string, string | undefined>, says: RegExp): void {
    const env = hostedEnv(cert, apiUrl, port, extra)
    if (extra.SHATALE_MCP_TRANSPORT) env.SHATALE_MCP_TRANSPORT = extra.SHATALE_MCP_TRANSPORT
    const r = runToExit(env)
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(says)
    // A refusal never quotes the material it refused.
    expect(r.stderr).not.toContain(SERVICE_IDENTITY)
    expect(r.stderr).not.toContain('PRIVATE KEY')
    expect(r.stderr).not.toContain('sk_sandbox_0000')
  }

  // One declaration per case, not a loop: tests/tool-coverage.md states this file's count, and a count
  // read off the source must be the count a run produces.
  test('hosted mode refuses to start holding a publisher key', () => {
    refuses({ SHATALE_API_KEY: 'sk_sandbox_0000000000000000000000' }, /refuses to start holding a publisher key/)
  })
  test('hosted mode refuses to start without a public URL', () => {
    refuses({ SHATALE_MCP_PUBLIC_URL: undefined }, /SHATALE_MCP_PUBLIC_URL is required/)
  })
  test('hosted mode refuses to start with an http public URL', () => {
    refuses({ SHATALE_MCP_PUBLIC_URL: 'http://mcp.example.test' }, /SHATALE_MCP_PUBLIC_URL must start with https/)
  })
  test('hosted mode refuses to start without the authorization server', () => {
    refuses({ SHATALE_MCP_AUTHORIZATION_SERVER: undefined }, /SHATALE_MCP_AUTHORIZATION_SERVER is required/)
  })
  test('hosted mode refuses to start without its service identity', () => {
    refuses({ SHATALE_MCP_SERVICE_IDENTITY: undefined }, /needs its service identity/)
  })
  test('hosted mode refuses to start with a placeholder service identity', () => {
    refuses({ SHATALE_MCP_SERVICE_IDENTITY: 'short' }, /needs its service identity/)
  })
  test('hosted mode refuses to start without its own TLS certificate', () => {
    refuses({ SHATALE_MCP_TLS_CERT: undefined, SHATALE_MCP_TLS_KEY: undefined }, /refuses to start without its own TLS certificate/)
  })
  test('hosted mode refuses to start with a certificate that is not one', () => {
    refuses(
      { SHATALE_MCP_TLS_CERT: '-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----' },
      /do not form a usable certificate/,
    )
  })
  test('hosted mode refuses to start when asked for stdio', () => {
    refuses({ SHATALE_MCP_TRANSPORT: 'stdio' }, /speaks HTTP only/)
  })
  test('hosted mode refuses to start with an unknown hosted switch', () => {
    refuses({ SHATALE_MCP_HOSTED: 'yes' }, /SHATALE_MCP_HOSTED="yes" is not a value/)
  })
})
