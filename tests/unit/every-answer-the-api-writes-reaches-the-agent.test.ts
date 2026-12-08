import { describe, test, expect, vi, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ShataleClient } from '../../src/client.js'
import { createPurchaseTools } from '../../src/tools/purchase.js'

/**
 * EVERY ANSWER THE API WRITES ON A PURCHASE ROUTE REACHES THE AGENT, KEY FOR KEY, TYPE FOR TYPE, VALUE FOR VALUE.
 *
 * shatale-api generates tests/fixtures/api/mcp_wire_responses.json from its real handlers: for each route this
 * server calls, the SHAPES of the bodies it answers (key names and JSON types, no values), one variant per
 * kind of answer. Its header says this server copies it byte for byte and checks that every key of every
 * purchase-route variant reaches the agent through its tools with the same JSON type and value — the tools pass
 * these bodies through, they do not decode them. This file is that check. The API side compares the sha256
 * recorded in tests/fixtures/api/mcp_wire_responses.source.json with its own file, so a copy left behind is seen
 * there.
 *
 * WHAT IS CHECKED. For every variant of the four purchase routes the tools call (POST /v1/purchases,
 * GET /v1/purchases/{id}, DELETE /v1/purchases/{id}, GET /v1/purchases/{id}/await-approval), a body of that
 * shape is answered by a stubbed upstream to the REAL tool — ShataleClient.request, the PCI scrub, the tool's
 * own handling — and the tool's result, as the agent receives it, must carry every key of the body, at every
 * depth, with the same JSON type and the same value. A key the path drops, renames, re-types or rewrites is red,
 * by route, variant and key path. None of these bodies carries a card-shaped node, so the scrub has nothing to cut here; a scrub
 * that starts cutting one of them is a loss like any other.
 *
 * THE COPY IS NOT EDITED HERE. tests/fixtures/api/mcp_wire_responses.source.json records the commit and the
 * sha256 of the API's file it was copied from; the copy must hash to that record. Updating it means copying
 * the API's file again and recording the new commit — never editing the JSON by hand.
 */

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, '..', 'fixtures', 'api', 'mcp_wire_responses.json')
const SOURCE = join(here, '..', 'fixtures', 'api', 'mcp_wire_responses.source.json')

type Shape = string | Shape[] | { [k: string]: Shape }
interface Variant {
  variant: string
  source: string
  status: number
  shape: Shape
}
interface Route {
  method: string
  path: string
  handler: string
  responses: Variant[]
}
interface Fixture {
  about: string
  routes: Route[]
}

const raw = readFileSync(FIXTURE)
const fixture = JSON.parse(raw.toString('utf8')) as Fixture
const source = JSON.parse(readFileSync(SOURCE, 'utf8')) as { repository: string; path: string; commit: string; sha256: string }

/** A value of the shape's type. Strings carry their key path, so a value moved to another key is visible. */
function synthesize(shape: Shape, path: string): unknown {
  if (Array.isArray(shape)) return shape.length === 0 ? [] : [synthesize(shape[0], `${path}[0]`)]
  if (typeof shape === 'object' && shape !== null) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(shape)) out[k] = synthesize(v, path === '' ? k : `${path}.${k}`)
    return out
  }
  switch (shape) {
    case 'string':
      return `v:${path}`
    case 'integer':
      return 7
    case 'number':
      return 1.5
    case 'boolean':
      return true
    case 'null':
      return null
    default:
      throw new Error(`the fixture names a JSON type this test does not know: ${String(shape)} at ${path}`)
  }
}

function kind(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

/** Every key path of `sent` that `received` does not carry with the same JSON type and value. */
function lost(sent: unknown, received: unknown, path = ''): string[] {
  const out: string[] = []
  if (kind(sent) !== kind(received)) {
    out.push(`${path || '(body)'}: sent ${kind(sent)}, the agent got ${kind(received)}`)
    return out
  }
  if (Array.isArray(sent)) {
    sent.forEach((v, i) => out.push(...lost(v, (received as unknown[])[i], `${path}[${i}]`)))
    return out
  }
  if (sent === null || typeof sent !== 'object') {
    // A leaf: the same value, not only the same type — a value the path rewrites or moves is a loss too.
    if (sent !== received) out.push(`${path || '(body)'}: sent ${JSON.stringify(sent)}, the agent got ${JSON.stringify(received)}`)
    return out
  }
  const r = received as Record<string, unknown>
  for (const [k, v] of Object.entries(sent as Record<string, unknown>)) {
    const p = path === '' ? k : `${path}.${k}`
    if (!(k in r)) out.push(`${p}: dropped`)
    else out.push(...lost(v, r[k], p))
  }
  return out
}

const BASE = 'https://api.example.test'
const PERSON = 'u_fixture'

type Call = (client: ShataleClient) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>
const TOOLS = (c: ShataleClient) => createPurchaseTools(c, { isSandbox: true }).handlers
const CALLS: Record<string, Call> = {
  'POST /v1/purchases': (c) =>
    TOOLS(c).request_purchase({
      publisher_user_id: PERSON,
      agent_id: 'agent_fixture',
      merchant: 'shop.example',
      amount: 12,
      currency: 'EUR',
      description: 'fixture',
    } as Record<string, unknown>) as ReturnType<Call>,
  'GET /v1/purchases/{id}': (c) =>
    TOOLS(c).get_purchase_status({ purchase_id: 'pur_fixture', publisher_user_id: PERSON } as Record<string, unknown>) as ReturnType<Call>,
  'DELETE /v1/purchases/{id}': (c) =>
    TOOLS(c).cancel_purchase({ purchase_id: 'pur_fixture', publisher_user_id: PERSON } as Record<string, unknown>) as ReturnType<Call>,
  'GET /v1/purchases/{id}/await-approval': (c) =>
    TOOLS(c).await_purchase_approval({ purchase_id: 'pur_fixture', publisher_user_id: PERSON } as Record<string, unknown>) as ReturnType<Call>,
}

/** Answers `body` with `status` to every request, and runs `call` against it — under fake time for the wait. */
async function throughTheTool(route: string, status: number, body: unknown): Promise<unknown> {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fn)
  const client = new ShataleClient(BASE, 'sk_sandbox_fixture')
  let result: Awaited<ReturnType<Call>>
  if (route.endsWith('/await-approval') && (body as { outcome?: unknown }).outcome === 'still_waiting') {
    // The tool polls until its own budget runs out, then RETURNS the still_waiting answer. Fake time takes
    // it there without the minute a real clock would.
    vi.useFakeTimers()
    const pending = CALLS[route](client)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    result = await pending
  } else {
    result = await CALLS[route](client)
  }
  expect(fn, `${route}: the tool made no request`).toHaveBeenCalled()
  expect(result.isError, `${route}: the tool answered an error over a ${status} — ${result.content[0]?.text}`).not.toBe(true)
  return JSON.parse(result.content[0]?.text ?? 'null')
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the copy of the API answer fixture', () => {
  test('is the bytes of the API file it names — copied, never edited here', () => {
    const sha = createHash('sha256').update(raw).digest('hex')
    expect(sha, `the copy hashes to ${sha}, the record names ${source.commit}:${source.path} as ${source.sha256}`).toBe(source.sha256)
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(source.path).toBe('apps/api/api/v1/testdata/mcp_wire_responses.json')
  })

  test('still says this server reads it', () => {
    expect(fixture.about).toContain('shatale-mcp-server copies this file byte for byte')
  })
})

describe('every answer of a purchase route reaches the agent whole', () => {
  const routes = fixture.routes.filter((r) => `${r.method} ${r.path}` in CALLS)

  test('the four purchase routes the tools call are all in the fixture, with their variants', () => {
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(Object.keys(CALLS).sort())
    for (const r of routes) expect(r.responses.length, `${r.method} ${r.path} has no variant`).toBeGreaterThan(0)
  })

  for (const r of routes) {
    const route = `${r.method} ${r.path}`
    for (const v of r.responses) {
      test(`${route} — ${v.variant} (${v.status}): every key, at every depth, with its type`, async () => {
        const body = synthesize(v.shape, '')
        const received = await throughTheTool(route, v.status, body)
        expect(lost(body, received), `${route} ${v.variant}: what the agent did not get as the API wrote it`).toEqual([])
      })
    }
  }
})
