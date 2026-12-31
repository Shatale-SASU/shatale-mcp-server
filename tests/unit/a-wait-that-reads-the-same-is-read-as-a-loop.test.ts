import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ShataleClient } from '../../src/client.js'
import {
  createPurchaseTools,
  forgetCardWaits,
  trackCardWait,
  withAwaitNextStep,
  withWaitCounted,
} from '../../src/tools/purchase.js'
import type { ToolContext } from '../../src/types.js'

/**
 * SHAT-9099 — a still_waiting that reads the same every time is read as a loop, and the agent stops waiting.
 *
 * MEASURED ON HERMES v1.0.0 (Jira SHAT-9099, comment 34515): its guard against repeated tool calls
 * (agent/tool_guardrails.py, threshold 3) appends "Do not repeat it … proceed with what you have" to the third tool
 * result in a row identical to the ones before. The API's still_waiting for a purchase nobody has answered is the
 * same bytes every time, so the third await_purchase_approval was marked, and the agent gave up the wait after ~2.5 min.
 *
 * THE FAKE API BELOW ANSWERS THE SAME BYTES EVERY TIME, as the real one did. Whatever differs between the three
 * answers the agent gets is ours — and it must be only what is true at each check: checked_at, waited_seconds, and
 * the next_step that says the count.
 *
 * BOTH ROADS: the hosted server and stdio build the same tool (createPurchaseTools); each case runs on both, so a
 * change made on one road only is red here.
 *
 * THE LITERALS ARE THE PIN, typed here and not imported (the product's words, byte for byte).
 */

const PERSON = (n: number) =>
  `Still waiting for the person's answer (${n} s so far). Call await_purchase_approval again now; they answer in Shatale.`
const CARD =
  "The person approved. Shatale is getting the card ready; this takes seconds. Call await_purchase_approval again now. Don't ask the person anything."
const CARD_LONGER =
  "The person approved, but the card is taking longer than usual. Keep calling await_purchase_approval; don't ask the person to approve again."
const PLAIN = "Call await_purchase_approval again now. Don't ask the person to write to you."

const CREATED_AT = '2026-12-11T09:00:00Z'
const CREATED_MS = Date.parse(CREATED_AT)

const OPEN_QUESTION = {
  outcome: 'still_waiting',
  purchase: {
    purchase_id: 'pur_9099',
    status: 'pending_approval',
    is_ready: false,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
}
const CARD_BEING_MADE = { ...OPEN_QUESTION, reason: 'approved_getting_card' }

/** An API that answers `body` after `callMs`, the same bytes every time. */
function sameBytesEveryTime(body: unknown, callMs: number, bound = 30_000) {
  const bytes = JSON.stringify(body)
  const client = {
    requestTimeoutMs: bound,
    async awaitPurchaseApproval() {
      await new Promise((r) => setTimeout(r, callMs))
      return JSON.parse(bytes)
    },
  }
  return client as unknown as ShataleClient
}

const ROADS = [
  { name: 'hosted', hosted: true },
  { name: 'stdio', hosted: false },
] as const

async function callOnce(client: ShataleClient, hosted: boolean, ctx?: ToolContext): Promise<string> {
  const tools = createPurchaseTools(client, { isSandbox: false, hosted })
  const args = hosted ? { purchase_id: 'pur_9099' } : { purchase_id: 'pur_9099', publisher_user_id: 'u_9099' }
  const pending = tools.handlers.await_purchase_approval(args, ctx)
  await vi.runAllTimersAsync()
  const res = await pending
  expect(res.isError, res.content[0].text).not.toBe(true)
  return res.content[0].text
}

/** The answer without what is ours: what is left must be the API's answer, unchanged. */
function withoutOurs(text: string): unknown {
  const { checked_at: _c, waited_seconds: _w, next_step: _n, ...rest } = JSON.parse(text) as Record<string, unknown>
  return rest
}

beforeEach(() => {
  vi.useFakeTimers({ now: CREATED_MS + 10_000 })
  forgetCardWaits()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SHAT-9099: three still_waiting in a row are three different answers, each one true', () => {
  for (const road of ROADS) {
    test(`${road.name}: nobody has answered — waited_seconds grows, checked_at moves, next_step says the count`, async () => {
      const client = sameBytesEveryTime(OPEN_QUESTION, 24_500)
      const texts = [await callOnce(client, road.hosted), await callOnce(client, road.hosted), await callOnce(client, road.hosted)]

      expect(new Set(texts).size, `three answers, ${new Set(texts).size} different:\n${texts.join('\n')}`).toBe(3)
      const bodies = texts.map((t) => JSON.parse(t) as Record<string, unknown>)
      // Each tool call waits 49 s (two API calls of 24.5 s); the first starts 10 s after the purchase was made.
      expect(bodies.map((b) => b.waited_seconds)).toEqual([59, 108, 157])
      expect(bodies.map((b) => b.checked_at)).toEqual([
        new Date(CREATED_MS + 59_000).toISOString(),
        new Date(CREATED_MS + 108_000).toISOString(),
        new Date(CREATED_MS + 157_000).toISOString(),
      ])
      expect(bodies.map((b) => b.next_step)).toEqual([PERSON(59), PERSON(108), PERSON(157)])
      // The difference is only in the fields that say the time: the API's answer is there unchanged.
      for (const t of texts) expect(withoutOurs(t)).toEqual(OPEN_QUESTION)
      // And the API's keys come first, ours after them, next_step last.
      expect(Object.keys(bodies[0])).toEqual(['outcome', 'purchase', 'waited_seconds', 'checked_at', 'next_step'])
    })

    test(`${road.name}: nobody was asked, the card is being made (SHAT-9795) — the count moves, no word about an answer`, async () => {
      const sent = { ...OPEN_QUESTION, reason: 'not_required_getting_card', purchase: { ...OPEN_QUESTION.purchase, status: 'created' } }
      const client = sameBytesEveryTime(sent, 24_500)
      const texts = [await callOnce(client, road.hosted), await callOnce(client, road.hosted), await callOnce(client, road.hosted)]

      const bodies = texts.map((t) => JSON.parse(t) as Record<string, unknown>)
      expect(bodies.map((b) => b.waited_seconds)).toEqual([59, 108, 157])
      expect(new Set(bodies.map((b) => b.next_step))).toEqual(
        new Set(["No approval is needed. Shatale is getting the card ready. Call await_purchase_approval again now. Don't ask the person anything."]),
      )
      for (const t of texts) expect(withoutOurs(t)).toEqual(sent)
    })

    test(`${road.name}: the person approved, the card is being made — the card's words, and the count moves`, async () => {
      const client = sameBytesEveryTime(CARD_BEING_MADE, 24_500)
      const texts = [await callOnce(client, road.hosted), await callOnce(client, road.hosted), await callOnce(client, road.hosted)]

      expect(new Set(texts).size).toBe(3)
      const bodies = texts.map((t) => JSON.parse(t) as Record<string, unknown>)
      expect(bodies.map((b) => b.waited_seconds)).toEqual([59, 108, 157])
      // Seen first at 34.5 s after the purchase; answered at 59, 108, 157: 24.5 s, then 73.5 s and 122.5 s.
      expect(bodies.map((b) => b.next_step)).toEqual([CARD, CARD_LONGER, CARD_LONGER])
      for (const t of texts) expect(withoutOurs(t)).toEqual(CARD_BEING_MADE)
    })
  }

  test('stdio with progress, the long wait: the count is the one at the last check', async () => {
    const client = sameBytesEveryTime(OPEN_QUESTION, 24_500)
    const body = JSON.parse(
      await callOnce(client, false, { hasProgressToken: true, reportProgress: async () => {} }),
    ) as Record<string, unknown>
    expect(body.next_step).toBe(PERSON(body.waited_seconds as number))
    expect(Math.floor((Date.parse(body.checked_at as string) - CREATED_MS) / 1000)).toBe(body.waited_seconds)
    expect(body.waited_seconds as number).toBeGreaterThan(60)
  })
})

describe('SHAT-9099: the card is "taking longer than usual" from 60 s of it on', () => {
  test('59 s — the first words; 60 s and 61 s — the second (through the tool, both roads)', async () => {
    for (const road of ROADS) {
      forgetCardWaits()
      // A bound of 54 s: one API call per tool call (2 s pace + 54 s > 55 s), answered 1 s after it begins.
      const client = sameBytesEveryTime(CARD_BEING_MADE, 1_000, 54_000)
      const at = (startMs: number) => {
        vi.setSystemTime(CREATED_MS + startMs)
        return callOnce(client, road.hosted)
      }
      const first = JSON.parse(await at(100_000)) // seen at 101 s
      const s59 = JSON.parse(await at(159_000)) // checked at 160 s: 59 s of the card
      const s60 = JSON.parse(await at(160_000))
      const s61 = JSON.parse(await at(161_000))
      expect([first.next_step, s59.next_step, s60.next_step, s61.next_step], road.name).toEqual([
        CARD,
        CARD,
        CARD_LONGER,
        CARD_LONGER,
      ])
    }
  })

  test('at the edge, by the helpers', () => {
    for (const [ms, words] of [
      [0, CARD],
      [59_000, CARD],
      [59_999, CARD],
      [60_000, CARD_LONGER],
      [61_000, CARD_LONGER],
    ] as const) {
      forgetCardWaits()
      trackCardWait('p', CARD_BEING_MADE, 1_000)
      const waited = trackCardWait('p', CARD_BEING_MADE, 1_000 + ms)
      expect(waited).toBe(ms)
      expect(withAwaitNextStep(CARD_BEING_MADE, waited).next_step, String(ms)).toBe(words)
    }
  })

  test('the count starts again once the purchase answers anything else', () => {
    trackCardWait('p', CARD_BEING_MADE, 0)
    expect(trackCardWait('p', CARD_BEING_MADE, 90_000)).toBe(90_000)
    expect(trackCardWait('p', OPEN_QUESTION, 91_000)).toBeUndefined()
    expect(trackCardWait('p', CARD_BEING_MADE, 92_000)).toBe(0)
  })

  test('one purchase\'s card is not another\'s', () => {
    trackCardWait('a', CARD_BEING_MADE, 0)
    expect(trackCardWait('b', CARD_BEING_MADE, 90_000)).toBe(0)
  })
})

describe('SHAT-9099: no time is said where nobody is being waited for, and none is made up', () => {
  test('a requirement, an email to send, an unknown reason: checked_at only, and the plain words', () => {
    for (const sent of [
      { outcome: 'still_waiting', purchase: { status: 'onboarding_required', created_at: CREATED_AT } },
      { outcome: 'still_waiting', purchase: { status: 'blocked', created_at: CREATED_AT } },
      { outcome: 'still_waiting', reason: 'something_new', purchase: { status: 'pending_approval', created_at: CREATED_AT } },
    ]) {
      const got = withAwaitNextStep(withWaitCounted(sent, CREATED_MS + 30_000)) as Record<string, unknown>
      expect(got, JSON.stringify(sent)).toEqual({
        ...sent,
        checked_at: new Date(CREATED_MS + 30_000).toISOString(),
        next_step: PLAIN,
      })
    }
  })

  test('no created_at, one that is not a time, or one after the check: no waited_seconds, and no count in the words', () => {
    for (const purchase of [
      { status: 'pending_approval' },
      { status: 'pending_approval', created_at: 'not a time' },
      { status: 'pending_approval', created_at: '2026-12-11T09:00:31Z' },
    ]) {
      const got = withAwaitNextStep(withWaitCounted({ outcome: 'still_waiting', purchase }, CREATED_MS + 30_000))
      expect(got, JSON.stringify(purchase)).not.toHaveProperty('waited_seconds')
      expect(got.next_step).toBe(PLAIN)
      expect(got).toHaveProperty('checked_at', new Date(CREATED_MS + 30_000).toISOString())
    }
  })

  test('nothing is added to any other outcome', () => {
    for (const outcome of ['approved', 'declined', 'expired', 'ended', 'zz_future']) {
      const sent = { outcome, purchase: { status: 'payment_ready', created_at: CREATED_AT } }
      const got = withWaitCounted(sent, CREATED_MS + 30_000)
      expect(got, outcome).toEqual(sent)
    }
  })

  test('fields the API wrote itself are kept as written', () => {
    const sent = { ...OPEN_QUESTION, waited_seconds: 7, checked_at: 'from the API' }
    const got = withAwaitNextStep(withWaitCounted(sent, CREATED_MS + 30_000))
    expect(got).toEqual({ ...sent, next_step: PERSON(7) })
  })
})
