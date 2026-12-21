import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { McpTestClient } from '../harness/mcpClient'
import { ShataleClient } from '../../src/client.js'
import { buildHostedRoster } from '../../src/hosted/roster.js'
// @ts-expect-error — plain ESM shared with scripts/, no types alongside it
import { MODES } from '../../scripts/lib/serverRoster.mjs'

/**
 * SHAT-9462 — EVERY TOOL SAYS WHETHER IT REACHES THE OPEN WORLD.
 *
 * A directory of ChatGPT plugins requires readOnlyHint, destructiveHint AND openWorldHint on every tool. The MCP
 * specification reads a missing openWorldHint as true, so the hint is stated on every tool, in every mode and on the
 * hosted server.
 *
 * The classification, copied here BY NAME, not read from the sources: a tool reaches the open world when what it does
 * or returns lives beyond Shatale — a purchase whose card a shop charges, the card handed to a shop's form, sign-in
 * details for a store, mail a store sent. Every other tool works inside Shatale and states false.
 */
const OPEN_WORLD = ['get_credential_emails', 'request_purchase', 'request_temporary_credentials', 'reveal_card']

type Listed = { name: string; annotations?: { openWorldHint?: unknown } }

const offered = new Map<string, Listed[]>()

describe('SHAT-9462: every tool says whether it reaches the open world', () => {
  const clients: McpTestClient[] = []

  beforeAll(async () => {
    for (const [id, , env] of MODES as Array<[string, string, Record<string, string>]>) {
      const c = new McpTestClient({ SHATALE_API_URL: 'http://127.0.0.1:9', ...env }, `open-world-${id}`)
      clients.push(c)
      await c.initialize()
      const res = await c.send('tools/list', {})
      const tools = res?.result?.tools as Listed[] | undefined
      if (!tools || tools.length === 0) throw new Error(`mode "${id}" advertised no tools — nothing was measured`)
      offered.set(id, tools)
    }
    offered.set('hosted', buildHostedRoster(new ShataleClient('https://api.example.test', '')).tools as Listed[])
  }, 60_000)

  afterAll(() => {
    for (const c of clients) c.close()
  })

  const all = () => [...offered.entries()].flatMap(([where, tools]) => tools.map((t) => ({ where, t })))

  it('the list is sorted', () => {
    expect(OPEN_WORLD).toEqual([...OPEN_WORLD].sort())
  })

  it('every tool, everywhere, states openWorldHint as a boolean', () => {
    // Positive control: the reader sees the roster.
    expect(new Set(all().map(({ t }) => t.name)).size).toBeGreaterThanOrEqual(20)
    const bad = all()
      .filter(({ t }) => typeof t.annotations?.openWorldHint !== 'boolean')
      .map(({ where, t }) => `${where}/${t.name}: openWorldHint ${String(t.annotations?.openWorldHint)}`)
    expect(bad).toEqual([])
  })

  it('openWorldHint: true on exactly the tools that reach beyond Shatale', () => {
    const open = [...new Set(all().filter(({ t }) => t.annotations?.openWorldHint === true).map(({ t }) => t.name))].sort()
    expect(open).toEqual(OPEN_WORLD)
    for (const name of OPEN_WORLD) {
      expect(all().some(({ t }) => t.name === name), `${name} was not offered anywhere — nothing measured`).toBe(true)
    }
  })
})
