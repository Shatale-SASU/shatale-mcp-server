import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ShataleClient } from '../../src/client.js'
import { createPurchaseTools, forgetCardWaits, NEXT_STEP_CARD_BEING_PREPARED } from '../../src/tools/purchase.js'
import type { ToolContext } from '../../src/types.js'

/**
 * SHAT-9094 — await_purchase_approval answers before the shortest timeout on its path cuts it.
 *
 * MEASURED IN PRODUCTION, 10.12.2026: an agent on the hosted server called await_purchase_approval and the call
 * failed at exactly 60.0 s. Each call to the API holds for the API's own budget (~24–25 s). The wait had a 50-second
 * budget checked only AFTER an answer: the second answer came at ~49 s, under 50, so a third call began and ended at
 * ~73 s. The hosted server answers as one JSON document, so nothing crossed the connection meanwhile, and the public
 * load balancer closed it at 60 s.
 *
 * A FAKE CLOCK AND A FAKE CLIENT, because the property is arithmetic on time: when each call begins, how long it may
 * run (the client's own bound on one request, 30 s), and when the answer leaves. Every call is recorded with its
 * start and end on the fake clock.
 */

const BOUND = 30_000

interface Call {
  start: number
  end: number
}

function fakeClient(callMs: number, answer: (n: number) => Record<string, unknown>, bound = BOUND) {
  const calls: Call[] = []
  const client = {
    requestTimeoutMs: bound,
    async awaitPurchaseApproval() {
      const start = Date.now()
      await new Promise((r) => setTimeout(r, callMs))
      calls.push({ start, end: Date.now() })
      return answer(calls.length)
    },
  }
  return { client: client as unknown as ShataleClient, calls }
}

const stillWaiting = () => ({ outcome: 'still_waiting', purchase: { status: 'pending_approval' } })

function listening(): ToolContext {
  return { hasProgressToken: true, reportProgress: async () => {} }
}

async function run(
  client: ShataleClient,
  opts: { hosted?: boolean; ctx?: ToolContext },
): Promise<{ body: Record<string, unknown>; answeredAt: number; isError: boolean }> {
  const tools = createPurchaseTools(client, { isSandbox: false, hosted: opts.hosted })
  const args = opts.hosted ? { purchase_id: 'pur_9094' } : { purchase_id: 'pur_9094', publisher_user_id: 'u_9094' }
  const pending = tools.handlers.await_purchase_approval(args, opts.ctx)
  await vi.runAllTimersAsync()
  const res = await pending
  return { body: JSON.parse(res.content[0].text), answeredAt: Date.now(), isError: res.isError === true }
}

/** The latest moment any call may still be running, judged by the bound the client enforces on it. */
const latestPossibleEnd = (calls: Call[], bound = BOUND) => Math.max(...calls.map((c) => c.start + bound))

beforeEach(() => {
  vi.useFakeTimers({ now: 0 })
  forgetCardWaits()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SHAT-9094: the wait answers inside the shortest timeout on its path', () => {
  test('calls of 24.5 s: exactly two, and still_waiting by ~49 s', async () => {
    const { client, calls } = fakeClient(24_500, stillWaiting)
    const { body, answeredAt, isError } = await run(client, {})

    expect(isError).toBe(false)
    expect(body.outcome).toBe('still_waiting')
    expect(
      calls.length,
      `${calls.length} calls (${JSON.stringify(calls)}): a third call begun at ~49 s ends at ~73 s, past the 60-second ` +
        'timeout — the production failure of 10.12.2026',
    ).toBe(2)
    expect(answeredAt).toBe(49_000)
  })

  test('no call is begun that could still run after 55 s — judged by the client bound, not by the typical answer', async () => {
    for (const callMs of [100, 1_000, 10_000, 24_500, 25_000, 29_999, 30_000]) {
      vi.setSystemTime(0)
      const { client, calls } = fakeClient(callMs, stillWaiting)
      const { answeredAt } = await run(client, {})
      expect(calls.length, `${callMs} ms: no call was made`).toBeGreaterThan(0)
      expect(latestPossibleEnd(calls), `${callMs} ms: ${JSON.stringify(calls)}`).toBeLessThanOrEqual(55_000)
      expect(answeredAt, `${callMs} ms`).toBeLessThanOrEqual(55_000)
    }
  })

  test('the hosted server never takes the five-minute wait, even when the client sent a progress token', async () => {
    const { client, calls } = fakeClient(24_500, stillWaiting)
    const { body, answeredAt } = await run(client, { hosted: true, ctx: listening() })

    expect(body.outcome).toBe('still_waiting')
    expect(
      calls.length,
      'the hosted server waited past its 60-second edge because the client asked for progress — progress never ' +
        'reaches the wire on a JSON answer',
    ).toBe(2)
    expect(latestPossibleEnd(calls)).toBeLessThanOrEqual(55_000)
    expect(answeredAt).toBeLessThanOrEqual(55_000)
  })

  test('control: stdio with a progress token still waits up to five minutes, and no call runs past them', async () => {
    const { client, calls } = fakeClient(24_500, stillWaiting)
    const { answeredAt } = await run(client, { ctx: listening() })

    expect(calls.length, 'the long wait is gone where progress does reach the client').toBeGreaterThan(2)
    expect(latestPossibleEnd(calls)).toBeLessThanOrEqual(5 * 60_000)
    expect(answeredAt).toBeGreaterThan(60_000)
    expect(answeredAt).toBeLessThanOrEqual(5 * 60_000)
  })

  test('the per-call bound is the client\'s own: a longer bound begins fewer calls', async () => {
    // 5-second answers. Bound 30 s: calls begin at 0, 5 … 25 (25 + 30 = 55). Bound 45 s: at 0, 5, 10 (10 + 45 = 55).
    const thirty = fakeClient(5_000, stillWaiting, 30_000)
    await run(thirty.client, {})
    vi.setSystemTime(0)
    const fortyFive = fakeClient(5_000, stillWaiting, 45_000)
    await run(fortyFive.client, {})

    expect(thirty.calls.map((c) => c.start)).toEqual([0, 5_000, 10_000, 15_000, 20_000, 25_000])
    expect(fortyFive.calls.map((c) => c.start)).toEqual([0, 5_000, 10_000])
  })

  test('an answer that changes ends the wait at once', async () => {
    const { client, calls } = fakeClient(24_500, (n) =>
      n < 2 ? stillWaiting() : { outcome: 'declined', purchase: { status: 'blocked' } },
    )
    const { body, answeredAt } = await run(client, {})
    expect(body.outcome).toBe('declined')
    expect(calls.length).toBe(2)
    expect(answeredAt).toBe(49_000)
  })

  test('reason approved_getting_card on still_waiting reaches the agent, with the next step beside it', async () => {
    const { client } = fakeClient(24_500, () => ({
      outcome: 'still_waiting',
      reason: 'approved_getting_card',
      purchase: { status: 'pending_approval' },
    }))
    const { body } = await run(client, { hosted: true })
    expect(body).toEqual({
      outcome: 'still_waiting',
      reason: 'approved_getting_card',
      purchase: { status: 'pending_approval' },
      checked_at: '1970-01-01T00:00:49.000Z',
      next_step: NEXT_STEP_CARD_BEING_PREPARED,
    })
  })
})
