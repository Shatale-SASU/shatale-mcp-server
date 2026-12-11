import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ShataleClient } from '../../src/client.js'
import { createPurchaseTools, forgetCardWaits, trackCardWait, withAwaitNextStep } from '../../src/tools/purchase.js'

/**
 * SHAT-9162 — THE CARD IS "TAKING LONGER THAN USUAL" COUNTED FROM THE PERSON'S YES, NOT FROM WHEN THIS PROCESS FIRST
 * SAW IT.
 *
 * Until now the API's answer carried no moment of the approval, and this server counted the 60 s from the first
 * approved_getting_card it had received itself (SHAT-9099): a restart, a second process, or an agent that came back a
 * minute after the yes started from zero. shatale-api now writes `approved_at` (UTC) beside reason
 * approved_getting_card, from the approved question's row. When it is a time and not later than this server's clock,
 * the wait is counted from it; otherwise the count this process has seen stands, as before.
 *
 * BOTH ROADS: the hosted server and stdio build the same tool (createPurchaseTools); the cases through the tool run
 * on both. THE LITERALS ARE THE PIN, typed here and not imported (the product's words via Voland, byte for byte).
 */

const CARD =
  "The person approved. Shatale is getting the card ready; this takes seconds. Call await_purchase_approval again now. Don't ask the person anything."
const CARD_LONGER =
  "The person approved, but the card is taking longer than usual. Keep calling await_purchase_approval; don't ask the person to approve again."

const CREATED_AT = '2026-12-11T09:00:00Z'
const CREATED_MS = Date.parse(CREATED_AT)

const CARD_BEING_MADE = {
  outcome: 'still_waiting',
  reason: 'approved_getting_card',
  purchase: {
    purchase_id: 'pur_9162',
    status: 'pending_approval',
    is_ready: false,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  },
}
const OPEN_QUESTION = { outcome: 'still_waiting', purchase: CARD_BEING_MADE.purchase }

/** The card being made, with the API's moment of the yes `msBefore` ms before `nowMs`, as the API writes it. */
const approvedBefore = (nowMs: number, msBefore: number) => ({
  ...CARD_BEING_MADE,
  approved_at: new Date(nowMs - msBefore).toISOString().replace('.000Z', 'Z'),
})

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

async function callOnce(client: ShataleClient, hosted: boolean): Promise<string> {
  const tools = createPurchaseTools(client, { isSandbox: false, hosted })
  const args = hosted ? { purchase_id: 'pur_9162' } : { purchase_id: 'pur_9162', publisher_user_id: 'u_9162' }
  const pending = tools.handlers.await_purchase_approval(args)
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

describe('SHAT-9162: with approved_at, the card is counted from the yes', () => {
  test('the first sighting already counts the time since the yes — an agent that comes back late is not at zero', () => {
    const now = CREATED_MS + 200_000
    expect(trackCardWait('p', approvedBefore(now, 70_000), now)).toBe(70_000)
  })

  test('at the edge: 59.999 s of the card is the first words, 60 s is the second', () => {
    for (const [ms, words] of [
      [0, CARD],
      [59_000, CARD],
      [59_999, CARD],
      [60_000, CARD_LONGER],
      [61_000, CARD_LONGER],
    ] as const) {
      forgetCardWaits()
      const now = CREATED_MS + 300_000
      const body = { ...CARD_BEING_MADE, approved_at: new Date(now - ms).toISOString() }
      const waited = trackCardWait('p', body, now)
      expect(waited, String(ms)).toBe(ms)
      expect(withAwaitNextStep(body, waited).next_step, String(ms)).toBe(words)
    }
  })

  test('a restart forgets what this process saw, and the count from the yes does not start again', () => {
    const now = CREATED_MS + 100_000
    trackCardWait('p', approvedBefore(now, 30_000), now)
    forgetCardWaits()
    expect(trackCardWait('p', approvedBefore(now + 31_000, 61_000), now + 31_000)).toBe(61_000)
  })

  test('the purchase answering anything else ends it, as before', () => {
    const now = CREATED_MS + 100_000
    expect(trackCardWait('p', approvedBefore(now, 90_000), now)).toBe(90_000)
    expect(trackCardWait('p', OPEN_QUESTION, now + 1_000)).toBeUndefined()
  })
})

describe('SHAT-9162: without a usable approved_at, the count this process has seen stands', () => {
  test('absent: the first sighting is zero and it grows from there', () => {
    expect(trackCardWait('p', CARD_BEING_MADE, 1_000)).toBe(0)
    expect(trackCardWait('p', CARD_BEING_MADE, 61_000)).toBe(60_000)
  })

  test('not a time — a word, a number, null, empty — is not a moment of the yes', () => {
    // 500 is BEFORE the clock below: a number taken as epoch ms would count, and must not.
    for (const at of ['soon', 500, null, '', true]) {
      forgetCardWaits()
      const body = { ...CARD_BEING_MADE, approved_at: at }
      expect(trackCardWait('p', body, 1_000), JSON.stringify(at)).toBe(0)
      expect(trackCardWait('p', body, 31_000), JSON.stringify(at)).toBe(30_000)
    }
  })

  test("later than this server's clock is not a wait of less than nothing: the process count, never negative", () => {
    const now = CREATED_MS + 100_000
    const ahead = { ...CARD_BEING_MADE, approved_at: new Date(now + 5_000).toISOString() }
    expect(trackCardWait('p', ahead, now)).toBe(0)
    expect(trackCardWait('p', ahead, now + 4_000)).toBe(4_000)
    // Once the clock passes the moment, the moment counts.
    expect(trackCardWait('p', ahead, now + 7_000)).toBe(2_000)
  })

  test('the first sighting is kept even while approved_at is there, so a later answer without it does not start late', () => {
    const now = CREATED_MS + 100_000
    expect(trackCardWait('p', approvedBefore(now, 20_000), now)).toBe(20_000)
    expect(trackCardWait('p', CARD_BEING_MADE, now + 50_000)).toBe(50_000)
  })
})

describe('SHAT-9162: through the tool, both roads', () => {
  for (const road of ROADS) {
    test(`${road.name}: a yes 90 s before the first call — the first answer already says the card takes longer`, async () => {
      // One API call per tool call (2 s pace + 54 s bound > 55 s), answered 1 s after it begins.
      const checkedAt = Date.now() + 1_000
      const sent = approvedBefore(checkedAt, 90_000)
      const text = await callOnce(sameBytesEveryTime(sent, 1_000, 54_000), road.hosted)
      const body = JSON.parse(text) as Record<string, unknown>
      expect(body.next_step).toBe(CARD_LONGER)
      // approved_at reaches the agent as the API wrote it, and nothing else of the API's answer changes.
      expect(withoutOurs(text)).toEqual(sent)
      expect(Object.keys(body)).toEqual(['outcome', 'reason', 'purchase', 'approved_at', 'waited_seconds', 'checked_at', 'next_step'])
    })

    test(`${road.name}: a yes 5 s before — the first words`, async () => {
      const checkedAt = Date.now() + 1_000
      const text = await callOnce(sameBytesEveryTime(approvedBefore(checkedAt, 5_000), 1_000, 54_000), road.hosted)
      expect((JSON.parse(text) as Record<string, unknown>).next_step).toBe(CARD)
    })
  }
})
