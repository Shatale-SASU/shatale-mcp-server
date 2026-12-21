import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { McpTestClient } from '../harness/mcpClient'
import { ShataleClient } from '../../src/client.js'
import { buildHostedRoster } from '../../src/hosted/roster.js'
// @ts-expect-error — plain ESM shared with scripts/, no types alongside it
import { MODES } from '../../scripts/lib/serverRoster.mjs'

/**
 * SHAT-9253 — EVERY TOOL SAYS WHETHER IT CHANGES ANYTHING.
 *
 * A directory of MCP connectors requires «a title and the applicable hint: readOnlyHint: true for read-only tools,
 * and destructiveHint: true for tools that modify or delete data». A client uses the hints to decide when to ask the
 * person. So every tool, in every mode and on the hosted server, carries a title, an explicit readOnlyHint, and —
 * where readOnlyHint is false — an explicit destructiveHint.
 *
 * The classification is the product's (15.12.2026), copied here BY NAME, not read from the sources:
 *   - CHANGES DATA → destructiveHint: true. A purchase requested, cancelled or approved; credentials issued; a sandbox
 *     user, agent or onboarding written; a card revealed — a reveal is recorded and the card is marked revealed for good.
 *   - READS ONLY, but personal data, a secret or links that act for the person → readOnlyHint: false (the person is
 *     asked, see read-only-hint-only-where-approved.test.ts) and destructiveHint: false (nothing changes).
 *   - The tools with readOnlyHint: true are judged by read-only-hint-only-where-approved.test.ts.
 */
const CHANGES_DATA = [
  'cancel_purchase',
  'request_purchase',
  'request_temporary_credentials',
  'reveal_card',
  'sandbox_approve_purchase',
  'sandbox_complete_onboarding',
  'sandbox_create_agent',
  'sandbox_create_user',
]

const READS_WITH_CONFIRMATION = [
  'await_purchase_approval',
  'get_checkout_cardholder',
  'get_checkout_customer',
  'get_credential_emails',
  'get_credential_status',
  'get_purchase_status',
  'get_shipping_address',
]

type Listed = { name: string; title?: unknown; annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } }

/** Where the tools are offered -> the tools, as a client lists them. */
const offered = new Map<string, Listed[]>()

describe('SHAT-9253: every tool has a title and says whether it changes anything', () => {
  const clients: McpTestClient[] = []

  beforeAll(async () => {
    for (const [id, , env] of MODES as Array<[string, string, Record<string, string>]>) {
      const c = new McpTestClient({ SHATALE_API_URL: 'http://127.0.0.1:9', ...env }, `annotations-${id}`)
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

  it('the two lists are sorted and do not overlap', () => {
    for (const l of [CHANGES_DATA, READS_WITH_CONFIRMATION]) expect(l).toEqual([...l].sort())
    expect(CHANGES_DATA.filter((n) => READS_WITH_CONFIRMATION.includes(n))).toEqual([])
  })

  it('every tool, everywhere, has a title and an explicit readOnlyHint; where it is false, an explicit destructiveHint', () => {
    // Positive control: the reader sees the roster (23 distinct tools when written; the hosted server serves 14).
    expect(new Set(all().map(({ t }) => t.name)).size).toBeGreaterThanOrEqual(20)
    expect(offered.get('hosted')?.length ?? 0).toBeGreaterThanOrEqual(10)
    const bad: string[] = []
    for (const { where, t } of all()) {
      if (typeof t.title !== 'string' || t.title.trim() === '') bad.push(`${where}/${t.name}: no title`)
      const ro = t.annotations?.readOnlyHint
      if (typeof ro !== 'boolean') bad.push(`${where}/${t.name}: readOnlyHint ${String(ro)}`)
      if (ro === false && typeof t.annotations?.destructiveHint !== 'boolean') {
        bad.push(`${where}/${t.name}: readOnlyHint false without destructiveHint`)
      }
    }
    expect(bad).toEqual([])
  })

  it('destructiveHint: true on exactly the tools that change data', () => {
    const destructive = [...new Set(all().filter(({ t }) => t.annotations?.destructiveHint === true).map(({ t }) => t.name))].sort()
    expect(destructive).toEqual(CHANGES_DATA)
  })

  it('a read that asks the person first is readOnlyHint: false and destructiveHint: false', () => {
    for (const name of READS_WITH_CONFIRMATION) {
      const offers = all().filter(({ t }) => t.name === name)
      expect(offers.length, `${name} was not offered anywhere — nothing measured`).toBeGreaterThan(0)
      for (const { where, t } of offers) {
        expect(t.annotations?.readOnlyHint, `${where}/${name}`).toBe(false)
        expect(t.annotations?.destructiveHint, `${where}/${name}`).toBe(false)
      }
    }
  })

  it('a tool carries the same annotations wherever it is offered', () => {
    const seen = new Map<string, string>()
    for (const { where, t } of all()) {
      const a = JSON.stringify(t.annotations ?? null)
      const prev = seen.get(t.name)
      if (prev === undefined) seen.set(t.name, a)
      else expect(a, `${t.name} differs in ${where}`).toBe(prev)
    }
  })
})
