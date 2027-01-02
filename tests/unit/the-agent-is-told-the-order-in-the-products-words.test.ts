import { describe, test, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ShataleClient } from '../../src/client.js'
import {
  createPurchaseTools,
  withRequestNextStep,
  withAwaitNextStep,
  REQUEST_PURCHASE_ORDER,
  AWAIT_STILL_WAITING_SENTENCE,
  AWAIT_APPROVED_GETTING_CARD_SENTENCE,
  AWAIT_NOT_REQUIRED_GETTING_CARD_SENTENCE,
  NEXT_STEP_AWAIT_APPROVAL,
  NEXT_STEP_PAY_IF_NOT_PAID,
  FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY,
  NEXT_STEP_STILL_WAITING,
  SECOND_PURCHASE_AT_SHOP_NOTE,
} from '../../src/tools/purchase.js'
import { createCheckoutTools, CUSTOMER_ALREADY_AGREED } from '../../src/tools/checkout.js'
import { buildHostedRoster } from '../../src/hosted/roster.js'
import { PURCHASE_INSTRUCTIONS, TOOLS_THE_INSTRUCTIONS_NAME, instructionsFor } from '../../src/instructions.js'

/**
 * SHAT-9099 — the agent is told the order of a purchase, and that the person answers in Shatale, in the product's
 * words, byte for byte.
 *
 * MEASURED IN PRODUCTION, 10.12.2026: after the wait failed, the agent stopped and asked the person to tell it when
 * they had approved. The product's rule: the agent goes on by itself, and takes the person's name and e-mail from
 * Shatale. These texts are where it learns that — in the tool descriptions, in `next_step` beside the answers, in
 * the `instructions` the server gives on connect, and in the Hermes example's skill.
 *
 * THE LITERALS BELOW ARE THE PIN. They are typed here, not imported: a test comparing a constant with itself proves
 * nothing about the words.
 */

const ORDER =
  "Start here to buy something for the person. A purchase goes: request_purchase → await_purchase_approval (the person answers in the Shatale app) → the shop's form from get_checkout_customer and get_checkout_cardholder → the total checked → reveal_card → one payment. If you can't type a card number into the payment form, don't call reveal_card. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with cancel_purchase, which releases the hold. After a shop error the payment may already have gone through, and paying again would charge twice; get_purchase_status shows where the purchase stands. "
const STILL_WAITING =
  'or still_waiting, which means the person has not answered yet and there is no card to pay with; their answer can still come, and each call waits for it for a while before returning. The person answers in the Shatale app, not in this conversation.'
const GETTING_CARD =
  'With reason approved_getting_card, the person has already approved and the card is being prepared.'
const GETTING_CARD_UNASKED =
  'With reason not_required_getting_card, no approval is needed and the card is being prepared.'
const NEXT_CARD_UNASKED =
  "No approval is needed. Shatale is getting the card ready. Call await_purchase_approval again now. Don't ask the person anything."
const ALREADY_AGREED =
  ' The person agreed to share these with the shop when they connected you. Fields not returned here were not shared and can only come from the person.'
const INSTRUCTIONS =
  "Use Shatale to buy things for the person. Order: 1) request_purchase with the shop, the amount, the currency and what it is for. 2) If it needs approval, call await_purchase_approval and keep calling it until the answer changes. The person answers in Shatale, so don't ask them to write to you. 3) Fill the shop's form with get_checkout_customer (name and email of the person), get_checkout_cardholder (cardholder and billing address) and, if something is delivered, get_shipping_address. Don't ask the person for what Shatale gives you. 4) Check that the total and any monthly option match what the person asked for. If you can't type a card number into the payment form, don't call reveal_card. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with cancel_purchase, which releases the hold. 5) reveal_card, then pay once. After that the status can stay payment_ready until the shop collects the money: don't pay again. Never write the card details in a message. 6) If the shop shows an error, stop, call get_purchase_status and tell the person. Don't pay again or start a new purchase unless they ask."
const NEXT_AWAIT =
  "Call await_purchase_approval and keep calling it until the answer changes. Don't ask the person to write to you."
const NEXT_PAY =
  "If you haven't submitted payment for this purchase yet: fill the shop's form with get_checkout_customer and get_checkout_cardholder, check the total, then reveal_card and pay once. If you can't type a card number into the payment form, don't call reveal_card. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with cancel_purchase, which releases the hold. If you have submitted the payment, or aren't sure, do not pay again: check the shop's page and call get_purchase_status. After you pay, the status can stay payment_ready for hours or days until the shop collects the money; that does not mean the payment failed."
const NEXT_STILL = "Call await_purchase_approval again now. Don't ask the person to write to you."
const NEXT_PERSON = (n: number) =>
  `Still waiting for the person's answer (${n} s so far). Call await_purchase_approval again now; they answer in Shatale.`
const NEXT_CARD =
  "The person approved. Shatale is getting the card ready; this takes seconds. Call await_purchase_approval again now. Don't ask the person anything."
const PROCEDURE = [
  '1. Start the purchase with `request_purchase`: the shop, the amount and currency, and what it is for.',
  "2. If it needs approval, call `await_purchase_approval` and keep calling it until the answer changes. The person approves or declines in Shatale; you cannot do it for them, and they don't need to write to you.",
  '3. If declined, expired or ended, tell the person and stop. Do not start the same purchase again unless they ask.',
  "4. Open the shop's page and fill it with `get_checkout_customer` (the person's name and email), `get_checkout_cardholder` (cardholder and billing address) and, if something is delivered, `get_shipping_address`. Ask the person only for what Shatale does not give you.",
  "5. Check that the total and any monthly option match what the person asked for. If you can't type a card number into the payment form, don't call `reveal_card`. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with `cancel_purchase`, which releases the hold.",
  "6. Get the card with `reveal_card` and pay once. The status can stay `payment_ready` for hours or days after that; don't pay again because of it. Use it only for this purchase, and never write the card details in the chat.",
  '7. If the shop shows an error, stop, call `get_purchase_status` and tell the person. Do not pay again unless they ask.',
].join('\n')

/** get_checkout_customer as it was before SHAT-9099, and as it stays where no consent of that reach was given. */
const CUSTOMER_BEFORE =
  "The BUYER / customer identity to put in a merchant's name, email and customer/donor fields: the end-user this purchase is for. This is not the cardholder: the cardholder's and billing fields come from get_checkout_cardholder."

const BASE = 'https://api.example.test'

function stdioTools() {
  return createPurchaseTools({} as ShataleClient, { isSandbox: true }).tools
}
function hostedTools() {
  return buildHostedRoster(new ShataleClient(BASE, '')).tools
}
function descriptionOf(tools: { name: string; description: string }[], name: string): string {
  const t = tools.find((x) => x.name === name)
  expect(t, `${name} is not served here`).toBeDefined()
  return t!.description
}
const occurrences = (s: string, part: string) => s.split(part).length - 1

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the words are the product\'s, byte for byte', () => {
  test('each text', () => {
    expect(REQUEST_PURCHASE_ORDER).toBe(ORDER)
    expect(AWAIT_STILL_WAITING_SENTENCE).toBe(STILL_WAITING)
    expect(AWAIT_APPROVED_GETTING_CARD_SENTENCE).toBe(GETTING_CARD)
    expect(AWAIT_NOT_REQUIRED_GETTING_CARD_SENTENCE).toBe(GETTING_CARD_UNASKED)
    expect(CUSTOMER_ALREADY_AGREED).toBe(ALREADY_AGREED)
    expect(PURCHASE_INSTRUCTIONS).toBe(INSTRUCTIONS)
    expect(NEXT_STEP_AWAIT_APPROVAL).toBe(NEXT_AWAIT)
    expect(NEXT_STEP_PAY_IF_NOT_PAID).toBe(NEXT_PAY)
    expect(NEXT_STEP_STILL_WAITING).toBe(NEXT_STILL)
  })

  test('no text tells anyone to install the skill', () => {
    const skill = readFileSync(join(import.meta.dirname, '..', '..', 'examples', 'hermes', 'skills', 'shatale-payments', 'SKILL.md'), 'utf8')
    for (const text of [ORDER, STILL_WAITING, GETTING_CARD, ALREADY_AGREED, INSTRUCTIONS, NEXT_AWAIT, NEXT_PAY, NEXT_STILL, skill]) {
      expect(text).not.toMatch(/install/i)
    }
  })
})

describe('an agent that cannot type the card does not send the person to the app for it', () => {
  // SHAT-9775. Seen in testing: the agent told the person to open the card in the app and type it in; the app does not
  // show the card of a purchase. The sentence stands once in every place that says the purchase can't be finished here.
  const NO_CARD_IN_THE_APP =
    "Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase."
  const skill = () => readFileSync(join(import.meta.dirname, '..', '..', 'examples', 'hermes', 'skills', 'shatale-payments', 'SKILL.md'), 'utf8')
  test.each([
    ['the instructions on connect', () => PURCHASE_INSTRUCTIONS],
    ['next_step before the payment', () => NEXT_STEP_PAY_IF_NOT_PAID],
    ['request_purchase, stdio', () => descriptionOf(stdioTools(), 'request_purchase')],
    ['request_purchase, hosted', () => descriptionOf(hostedTools(), 'request_purchase')],
    ['the Hermes example', skill],
  ])('%s', (_where, text) => {
    const t = text()
    expect(occurrences(t, "this purchase can't be finished here.")).toBe(1)
    expect(occurrences(t, `this purchase can't be finished here. ${NO_CARD_IN_THE_APP} Offer to cancel it`)).toBe(1)
    expect(occurrences(t, NO_CARD_IN_THE_APP)).toBe(1)
  })
})

describe('request_purchase begins with the order', () => {
  test.each([
    ['stdio (sandbox or live with money)', stdioTools],
    ['hosted', hostedTools],
  ])('%s', (_where, tools) => {
    const d = descriptionOf(tools(), 'request_purchase')
    expect(d.startsWith(ORDER), d.slice(0, 120)).toBe(true)
    expect(d.slice(ORDER.length).startsWith('Request a purchase on behalf of a user.')).toBe(true)
    // The one sentence that said the order in a single step is gone, so the order is said once.
    expect(d).not.toContain('paying at the merchant is the next step')
    expect(occurrences(d, 'A purchase goes:')).toBe(1)
  })
})

describe('await_purchase_approval says what still_waiting means and what approved_getting_card means', () => {
  test.each([
    ['stdio', stdioTools],
    ['hosted', hostedTools],
  ])('%s', (_where, tools) => {
    const d = descriptionOf(tools(), 'await_purchase_approval')
    expect(d).toContain(`Returns approved, declined, expired, ended — ${STILL_WAITING} ${GETTING_CARD} ${GETTING_CARD_UNASKED} ended means there will be no answer`)
    expect(d).not.toContain('nobody has answered yet and you may call this again')
    expect(occurrences(d, 'or still_waiting')).toBe(1)
  })
})

describe('get_checkout_customer: the person already agreed — only where they did', () => {
  test('hosted: the consent screen said so, and the description says so', () => {
    expect(descriptionOf(hostedTools(), 'get_checkout_customer')).toBe(CUSTOMER_BEFORE + ALREADY_AGREED)
  })

  test('publisher key: no such consent on that path, so the description is unchanged', () => {
    expect(descriptionOf(createCheckoutTools({} as ShataleClient).tools, 'get_checkout_customer')).toBe(CUSTOMER_BEFORE)
  })
})

describe('the instructions on connect', () => {
  test('the list of tools they name is the list in the text', () => {
    // Every snake_case word in the text is a tool it names — or the one purchase status it names.
    const named = new Set(INSTRUCTIONS.match(/\b[a-z]+(?:_[a-z]+)+\b/g))
    named.delete('payment_ready')
    expect([...named].sort()).toEqual([...TOOLS_THE_INSTRUCTIONS_NAME].sort())
  })

  test('every tool they name is served to the person\'s hosted grant', () => {
    const served = hostedTools().map((t) => t.name)
    for (const name of TOOLS_THE_INSTRUCTIONS_NAME) expect(served, name).toContain(name)
    expect(instructionsFor(served)).toBe(INSTRUCTIONS)
  })

  test('a server missing any one of them gives none', () => {
    const served = hostedTools().map((t) => t.name)
    for (const name of TOOLS_THE_INSTRUCTIONS_NAME) {
      expect(instructionsFor(served.filter((n) => n !== name)), name).toBeUndefined()
    }
  })
})

describe('next_step on request_purchase', () => {
  test('pending_approval: wait for the person', () => {
    expect(withRequestNextStep({ purchase_id: 'p', status: 'pending_approval' })).toEqual({
      purchase_id: 'p',
      status: 'pending_approval',
      next_step: NEXT_AWAIT,
    })
  })

  test('payment_ready: fill the form, check, reveal, pay once', () => {
    expect(withRequestNextStep({ purchase_id: 'p', status: 'payment_ready' })).toEqual({
      purchase_id: 'p',
      status: 'payment_ready',
      next_step: NEXT_PAY,
    })
  })

  test('nothing on any other status, nor on a payment_ready purchase parked for review', () => {
    for (const status of ['onboarding_required', 'delegation_required', 'blocked', 'failed', 'cancelled', 'created', 'completed', 'expired']) {
      expect(withRequestNextStep({ status }), status).not.toHaveProperty('next_step')
    }
    expect(withRequestNextStep({ status: 'payment_ready', parked_for_review: true })).not.toHaveProperty('next_step')
  })

  test('a next_step the API wrote itself is kept', () => {
    const sent = { status: 'pending_approval', next_step: 'from the API' }
    expect(withRequestNextStep(sent)).toEqual(sent)
  })

  test('through the real tool: after the API\'s keys and after the second-purchase note', async () => {
    const sent = { purchase_id: 'pur_9099', status: 'pending_approval', second_purchase_at_shop: true }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(sent), { status: 201 })))
    const res = await createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_9099'), { isSandbox: true }).handlers.request_purchase({
      publisher_user_id: 'u_9099',
      agent_id: 'agent_9099',
      merchant: 'shop.example',
      amount: 12,
      currency: 'EUR',
      description: 'next step',
    })
    const got = JSON.parse(res.content[0].text)
    // SHAT-9503: the key that went out comes last, after next_step.
    expect(got).toEqual({ ...sent, note: SECOND_PURCHASE_AT_SHOP_NOTE, next_step: NEXT_AWAIT, idempotency_key: expect.stringMatching(/^mcp-[0-9a-f]{32}$/) })
    expect(Object.keys(got)).toEqual([...Object.keys(sent), 'note', 'next_step', 'idempotency_key'])
  })
})

describe('next_step on await_purchase_approval', () => {
  test('still_waiting: call again now — said for its kind (SHAT-9099)', () => {
    // Nobody has answered, and no count to say: the plain text.
    const open = { outcome: 'still_waiting', purchase: { status: 'pending_approval' } }
    expect(withAwaitNextStep(open)).toEqual({ ...open, next_step: NEXT_STILL })
    // Nobody has answered, with a count: the person's wait, with its seconds.
    const counted = { ...open, waited_seconds: 42 }
    expect(withAwaitNextStep(counted)).toEqual({ ...counted, next_step: NEXT_PERSON(42) })
    // The person approved: the card, in seconds.
    const card = { outcome: 'still_waiting', reason: 'approved_getting_card', purchase: { status: 'pending_approval' } }
    expect(withAwaitNextStep(card)).toEqual({ ...card, next_step: NEXT_CARD })
    // Nobody was asked and the card is being made (SHAT-9795): no word about the person's answer, however long it takes.
    const unasked = { outcome: 'still_waiting', reason: 'not_required_getting_card', purchase: { status: 'created' } }
    expect(withAwaitNextStep(unasked)).toEqual({ ...unasked, next_step: NEXT_CARD_UNASKED })
    expect(withAwaitNextStep({ ...unasked, waited_seconds: 134 }, 134_000)).toEqual({ ...unasked, waited_seconds: 134, next_step: NEXT_CARD_UNASKED })
    // Anything else: no time said, even when a count is beside it.
    for (const sent of [
      { outcome: 'still_waiting', reason: 'something_new', purchase: { status: 'pending_approval' }, waited_seconds: 42 },
      { outcome: 'still_waiting', purchase: { status: 'onboarding_required' }, waited_seconds: 42 },
      { outcome: 'still_waiting', purchase: { status: 'blocked' }, waited_seconds: 42 },
    ]) {
      expect(withAwaitNextStep(sent), JSON.stringify(sent)).toEqual({ ...sent, next_step: NEXT_STILL })
    }
  })

  test('approved with the purchase payment_ready: fill the form, check, reveal, pay once', () => {
    for (const reason of [undefined, 'not_required']) {
      const sent = { outcome: 'approved', ...(reason ? { reason } : {}), purchase: { status: 'payment_ready' } }
      expect(withAwaitNextStep(sent), String(reason)).toEqual({ ...sent, next_step: NEXT_PAY })
    }
  })

  test('approved, but the answer does not show a card to pay with: nothing', () => {
    // completed: already paid — "pay once" would be the second payment. Parked: the issuer declined it.
    for (const purchase of [{ status: 'completed' }, { status: 'payment_ready', parked_for_review: true }, undefined, null, 'payment_ready']) {
      expect(withAwaitNextStep({ outcome: 'approved', purchase }), JSON.stringify(purchase)).not.toHaveProperty('next_step')
    }
  })

  test('declined, expired, ended and an unknown outcome: nothing', () => {
    for (const outcome of ['declined', 'expired', 'ended', 'zz_future', 'APPROVED']) {
      expect(withAwaitNextStep({ outcome, purchase: { status: 'payment_ready' } }), outcome).not.toHaveProperty('next_step')
    }
  })

  test('through the real client and tool, per outcome', async () => {
    const cases: [Record<string, unknown>, string | undefined][] = [
      [{ outcome: 'approved', purchase: { status: 'payment_ready' } }, NEXT_PAY],
      [{ outcome: 'approved', reason: 'not_required', purchase: { status: 'payment_ready' } }, NEXT_PAY],
      [{ outcome: 'approved', purchase: { status: 'completed' } }, undefined],
      [{ outcome: 'declined', purchase: { status: 'rejected' } }, undefined],
      [{ outcome: 'expired', purchase: { status: 'blocked' } }, undefined],
      [{ outcome: 'ended', reason: 'cancelled', purchase: { status: 'cancelled' } }, undefined],
    ]
    for (const [sent, next] of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(sent), { status: 200 })))
      const res = await createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_9099'), { isSandbox: true }).handlers.await_purchase_approval({
        purchase_id: 'pur_9099',
        publisher_user_id: 'u_9099',
      })
      const got = JSON.parse(res.content[0].text)
      expect(got, JSON.stringify(sent)).toEqual(next === undefined ? sent : { ...sent, next_step: next })
    }
  })

  test('reason approved_getting_card passes through the real client and the tool, unchanged', async () => {
    const sent = { outcome: 'still_waiting', reason: 'approved_getting_card', purchase: { purchase_id: 'pur_9099', status: 'pending_approval' } }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(sent), { status: 200 })))

    // The client keeps a key it does not type.
    expect(await new ShataleClient(BASE, 'sk_sandbox_9099').awaitPurchaseApproval('pur_9099', 'u_9099')).toEqual(sent)

    // A bound of 54 s lets the tool make one call and no second (2 s pace + 54 s > 55 s), so this takes ~2 s.
    const res = await createPurchaseTools(new ShataleClient(BASE, 'sk_sandbox_9099', 54_000), { isSandbox: true }).handlers.await_purchase_approval({
      purchase_id: 'pur_9099',
      publisher_user_id: 'u_9099',
    })
    const got = JSON.parse(res.content[0].text)
    expect(got).toEqual({ ...sent, checked_at: got.checked_at, next_step: NEXT_CARD })
    expect(Number.isFinite(Date.parse(got.checked_at))).toBe(true)
  })
})

describe('the Hermes example skill', () => {
  const skill = readFileSync(join(import.meta.dirname, '..', '..', 'examples', 'hermes', 'skills', 'shatale-payments', 'SKILL.md'), 'utf8')
  const section = (heading: string, next: string | undefined) => {
    const start = skill.indexOf(`## ${heading}\n`) + `## ${heading}\n`.length
    const end = next === undefined ? skill.length : skill.indexOf(`\n## ${next}`)
    return skill.slice(start, end)
  }

  test('the Procedure is the product\'s, byte for byte', () => {
    expect(section('Procedure', 'Pitfalls')).toBe(`${PROCEDURE}\n`)
  })

  test('When to use and Pitfalls are unchanged', () => {
    expect(section('When to use', 'Procedure')).toBe('When the person asks you to buy something and Shatale is connected.\n')
    expect(section('Pitfalls', undefined)).toBe(
      [
        "- Never invent an agent id or a purchase id: read them from Shatale's answers.",
        '- In the sandbox, `sandbox_approve_purchase` stands in for the person; in production only the person approves.',
        "- If a tool refuses, read its error and suggested_fix and tell the person what it says; don't retry blindly.",
        '',
      ].join('\n'),
    )
  })
})
