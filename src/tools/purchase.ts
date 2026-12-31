import { CANNOT_TYPE_THE_CARD } from '../instructions.js'
import { z } from 'zod'
import { DEFAULT_REQUEST_TIMEOUT_MS, newPurchaseIdempotencyKey, type ShataleClient } from '../client.js'
import type { ToolModule } from '../types.js'
import { jsonResult, textResult } from '../types.js'
import { errorResult } from '../errors.js'
import { requireId, personIdSchema } from '../validate.js'
import { normaliseCurrency, minorUnitExponent, toMinorUnits, maxPurchaseAmountMajor, MAX_PURCHASE_AMOUNT_MINOR } from '../minor-unit.js'
import { readPerson, markServedWithoutPerson, PUBLISHER_USER_ID_PROPERTY } from '../person-scope.js'

// Only for input that is not three letters (EURO, empty, digits); a three-letter code outside the table gets its own.
const CURRENCY_MUST_BE_ISO = 'currency must be a 3-letter ISO code'
/** Three letters, as the currency is read: anything else is not a currency code at all. */
const THREE_LETTERS = /^[A-Za-z]{3}$/

// F-003: Zod input validation schemas
const requestPurchaseSchema = z.object({
  publisher_user_id: personIdSchema,
  agent_id: z.string().min(1, 'agent_id is required'),
  merchant: z.string().min(1, 'merchant is required'),
  // The upper bound and the decimals depend on the currency, so they are checked below, on the whole object.
  amount: z.number().finite().positive('amount must be positive'),
  currency: z.string().regex(THREE_LETTERS, CURRENCY_MUST_BE_ISO).default('EUR'),
  description: z.string().min(1, 'description is required'),
  user_hint: z.object({
    email: z.string().email().optional(),
    name: z.string().optional(),
    phone: z.string().optional(),
    country: z.string().length(2).optional(),
  }).optional(),
  idempotency_key: z.string().optional(),
  requires_shipping: z.boolean().optional(),
})

/** An amount of each exponent, written with exactly as many decimals as the currency has. */
const AMOUNT_EXAMPLE_BY_EXPONENT: Readonly<Record<number, string>> = { 0: '1234', 2: '84.31', 3: '1.234', 4: '1.2345' }

export const AMOUNT_TOO_MANY_DECIMALS = (currency: string, exponent: number): string =>
  `amount has too many decimal places: ${currency} amounts have at most ${exponent} (e.g. ${AMOUNT_EXAMPLE_BY_EXPONENT[exponent]})`

export const CURRENCY_SHATALE_CANNOT_PAY_IN = (currency: string): string =>
  `${currency} is not a currency Shatale can pay in`

/**
 * SHAT-9284. The amount, read in its currency's minor unit, BEFORE anything is sent: a three-letter code whose minor
 * unit is not known is refused, more decimals than the currency has is refused (not rounded), and the bound is
 * 10,000,000 minor units of the currency — exactly the 100,000 EUR it always was — named in major units of the
 * currency.
 */
function checkAmountInItsCurrency(value: { amount?: unknown; currency?: unknown }, ctx: z.RefinementCtx): void {
  // Input that is not three letters already has its answer from the schema.
  if (typeof value.currency !== 'string' || !THREE_LETTERS.test(value.currency)) return
  const currency = normaliseCurrency(value.currency)
  if (minorUnitExponent(currency) === undefined) {
    // Never read as two decimals: a guessed exponent is a figure off by a power of ten.
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['currency'], message: CURRENCY_SHATALE_CANNOT_PAY_IN(currency) })
    return
  }
  if (typeof value.amount !== 'number' || !(value.amount > 0)) return
  const minor = toMinorUnits(value.amount, currency)
  if (!minor.ok) {
    if (minor.reason !== 'unknown_currency') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: AMOUNT_TOO_MANY_DECIMALS(currency, minor.exponent) })
    }
    return
  }
  if (minor.minor > MAX_PURCHASE_AMOUNT_MINOR) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['amount'],
      message: `amount exceeds maximum (${maxPurchaseAmountMajor(minor.exponent).toLocaleString('en-US')} ${currency})`,
    })
  }
}

const checkedRequestPurchaseSchema = requestPurchaseSchema.superRefine(checkAmountInItsCurrency)

// redactPurchaseCard moved to src/redact.ts and is now applied inside ShataleClient.request, so the
// guarantee is the client's rather than four call sites'. Re-exported here because the tests and
// tools that import it from this path are about the FUNCTION, and moving a file should not be the
// thing that breaks them.
export { redactPurchaseCard } from '../redact.js'

/**
 * The shortest gap this tool will leave between two calls to the API, whatever the API does.
 *
 * ⚠️ IT EXISTS BECAUSE THE PACE WAS SOMEBODY ELSE'S PROPERTY. The waiting endpoint holds each call
 * for its own budget, so the loop below was paced correctly — by the far side. Measured against an
 * upstream that answers instantly: 520,008 requests in 50 seconds, over ten thousand a second. The
 * tool written to END tight polling became the tightest polling loop in the product, and every other
 * assertion about it still passed. Two seconds is far below the API's own budget, so this never
 * fires in normal operation and is the whole defence when normal operation stops.
 */
const MIN_POLL_INTERVAL_MS = 2_000

/**
 * SHAT-9094. The shortest timeout between the agent and the answer of await_purchase_approval: the public load
 * balancer in front of the hosted server closes a connection that carries nothing for 60 seconds, and an MCP SDK
 * client gives a request 60 seconds unless told otherwise. The hosted server answers each request as one JSON
 * document (hosted/transport.ts), so nothing crosses that connection until the tool returns: the whole wait has
 * to fit under it.
 *
 * ⚠️ MEASURED IN PRODUCTION ON 10.12.2026, AND THIS IS WHAT IT REPLACES. The wait was a 50-second budget checked
 * only AFTER an answer. Each call holds for the API's own budget (~25 s), so the second answer came at ~49 s, under
 * 50, and a third call began and ended at ~73 s; the agent's request was cut at exactly 60.0 s. A deadline checked
 * after the fact bounds when the LAST CALL BEGINS, not when the answer leaves.
 */
export const SHORTEST_TIMEOUT_ON_THE_PATH_MS = 60_000

/** Room left under that timeout for the answer to be written and to travel back. */
export const ANSWER_MARGIN_MS = 5_000

/** How long the wait may last where nothing listens for progress, or progress cannot reach the wire. */
export const SHORT_WAIT_MS = SHORTEST_TIMEOUT_ON_THE_PATH_MS - ANSWER_MARGIN_MS

/** How long it may last where the client listens for progress and the progress reaches it (stdio, single-key HTTP). */
export const LONG_WAIT_MS = 5 * 60_000

/** The client's own bound on one request, read from the client that will make the call. */
function perCallLimitOf(client: ShataleClient): number {
  const ms = (client as { requestTimeoutMs?: unknown }).requestTimeoutMs
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_REQUEST_TIMEOUT_MS
}

/**
 * The outcomes this release knows. `ended` is new (SHAT-4363, shatale-api #3203): a cancelled,
 * abandoned or failed purchase used to answer `declined`, and an agent told the person "you said no"
 * about a decision nobody made. The owner's decision (29.09.2026) is that it is a different message.
 */
export const KNOWN_APPROVAL_OUTCOMES = ['approved', 'declined', 'expired', 'still_waiting', 'ended'] as const

/**
 * ⚠️ AN OUTCOME THIS RELEASE DOES NOT KNOW IS NOT AN APPROVAL — and it is said in the result, not
 * only in the description. The API grows its outcome list (it just did); a model reading a word it
 * was never told about guesses, and the one guess that costs money is "approved". The value is
 * passed through UNCHANGED — rewriting it would destroy what the server said — and a note beside it
 * names the rule. Only the literal `approved` is approval; nothing here ever adds it.
 */
export function withUnknownOutcomeNamed<T extends { outcome: string }>(result: T): T & { note?: string } {
  if ((KNOWN_APPROVAL_OUTCOMES as readonly string[]).includes(result.outcome)) return result
  return {
    ...result,
    note:
      `Unrecognised outcome ${JSON.stringify(result.outcome)} — treat it as NOT approved. ` +
      'Only "approved" means the person approved this purchase.',
  }
}

/**
 * What the agent is told when the person is asked about a SECOND purchase at a shop. A person who already has a
 * purchase at a shop that hasn't finished is asked about another one there, whatever their own approval setting;
 * the API answers it with status pending_approval and second_purchase_at_shop: true. Without a word on it the
 * likely next move is to ask again, so the answer says to wait for the person — in the product's own words. The
 * mark is set whether or not the person's own threshold would have asked too, and the answer does not say which
 * asked, so the sentence names no reason: only facts true in both cases.
 */
export const SECOND_PURCHASE_AT_SHOP_NOTE =
  "Waiting for the person's approval. They also already have a purchase at this shop that hasn't finished, " +
  'so this is a second one. Wait for their answer with await_purchase_approval. ' +
  "Don't request it again."

/**
 * SHAT-9503. The answer of request_purchase with the idempotency key that went out in the POST, so the agent can
 * repeat the purchase under it. Ours, not the API's: a key the API wrote in its answer is replaced by the one we
 * sent (its position in the answer is kept). An answer that is not an object is returned as it is.
 */
export function withIdempotencyKeySent(result: unknown, idempotencyKey: string): unknown {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
  return { ...(result as Record<string, unknown>), idempotency_key: idempotencyKey }
}

/**
 * The API's answer, unchanged, with SECOND_PURCHASE_AT_SHOP_NOTE beside it as `note` — only while the purchase is
 * pending_approval and marked as a second purchase at a shop. A `note` the API wrote itself is never replaced.
 */
export function withSecondPurchaseAtShopNoted(result: unknown): unknown {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
  const r = result as Record<string, unknown>
  if (r.status !== 'pending_approval' || r.second_purchase_at_shop !== true || 'note' in r) return result
  // SHAT-9472: an app that ends its turn on pending_approval is told the reason in next_step itself
  // (SECOND_PURCHASE_AT_SHOP_REASON); this note tells it to wait with await_purchase_approval, which it must not do.
  if (endsTurnOnPending(r)) return result
  return { ...r, note: SECOND_PURCHASE_AT_SHOP_NOTE }
}

/**
 * SHAT-9472. Whether the app holding a person's token ends its turn on pending_approval:
 * the API's ends_turn_on_pending, TRUE unless staff marked the app waits_in_turn (Hermes, OpenClaw). Present only on an
 * answer to a person's token (the hosted road); on a publisher's key it is absent and nothing changes.
 */
function endsTurnOnPending(r: Record<string, unknown>): boolean {
  return r.ends_turn_on_pending === true
}

/**
 * SHAT-9472 — the product's words, byte for byte. The next step of an app that ends its turn on
 * pending_approval: tell the person, end the turn, read the status in the next one. The main thing first: one external
 * platform (xAI) cuts a tool's text at about 260 characters.
 */
export function nextStepEndTurnOnPending(purchaseId: string): string {
  return (
    "Waiting for the person's approval. End your turn now and tell the person: \"Please approve this purchase in the " +
    'Shatale app." Do not wait or retry in this turn. In your next turn, call get_purchase_status with purchase_id ' +
    `${purchaseId}; continue only if it is approved.`
  )
}

/**
 * SHAT-9472 — the product's words, byte for byte. The reason of a second purchase at a shop, the
 * FIRST sentence before nextStepEndTurnOnPending, only when the answer says second_purchase_at_shop.
 */
export function secondPurchaseAtShopReason(shopName: string): string {
  return (
    `This is the person's second purchase at ${shopName}, so Shatale asks them to approve it, whatever the amount. ` +
    'Tell them this reason.'
  )
}

/**
 * SHAT-9099. The order of a purchase, in the product's words, byte for byte — the first words
 * of request_purchase, so an agent reads the order before it picks the tool. Ends with one space: the tool's own
 * description follows it.
 */
//
// SHAT-9253: the three texts below say what IS, not what the model must do. A directory's review rejects descriptions
// that tell the model how to behave («Describe what the tool does, and don't tell Claude how to behave»); the steps and
// the facts stay, the commands go. The product's words, byte for byte. `next_step` beside the answers is unchanged.
export const REQUEST_PURCHASE_ORDER =
  'Start here to buy something for the person. A purchase goes: request_purchase → await_purchase_approval (the ' +
  "person answers in the Shatale app) → the shop's form from get_checkout_customer and get_checkout_cardholder → " +
  'the total checked → reveal_card → one payment. ' +
  CANNOT_TYPE_THE_CARD +
  ' After a shop error the payment may already have gone through, and ' +
  'paying again would charge twice; get_purchase_status shows where the purchase stands. '

/** await_purchase_approval on still_waiting (SHAT-9099, SHAT-9253; the product's words byte for byte). */
export const AWAIT_STILL_WAITING_SENTENCE =
  'or still_waiting, which means the person has not answered yet and there is no card to pay with; their answer can ' +
  'still come, and each call waits for it for a while before returning. The person answers in the Shatale app, not ' +
  'in this conversation.'

/** await_purchase_approval on the reason the API gives a still_waiting whose card is being made (SHAT-9099, SHAT-9253). */
export const AWAIT_APPROVED_GETTING_CARD_SENTENCE =
  'With reason approved_getting_card, the person has already approved and the card is being prepared.'

/** The same for a purchase the person was never asked about (SHAT-9795). */
export const AWAIT_NOT_REQUIRED_GETTING_CARD_SENTENCE =
  'With reason not_required_getting_card, no approval is needed and the card is being prepared.'

/**
 * SHAT-9099. `next_step` beside the API's answer: what to do now, in the product's words, byte for byte. Only where
 * the answer leaves one thing to do — none for declined, expired, ended, or an outcome this release does not know.
 */
/**
 * SHAT-9187 п.3, SHAT-9263. `next_step` beside a request_purchase answer blocked with block_reason agent_card_busy: the
 * API refused this purchase BEFORE any hold on the person's card, because the agent's cards are held by its earlier
 * purchases that have not finished (`blocking_purchase_id` names one of them) or its card is resting (no id). An agent
 * may hold up to three cards, so the busy text speaks of all of them and does NOT put the id into the sentence: the
 * agent reads it from the `blocking_purchase_id` field and checks it with get_purchase_status. The busy text is chosen
 * only when `blocking_purchase_id` has the shape of our purchase ids; anything else gets the resting-card text.
 */
export function nextStepAgentCardBusy(blockingPurchaseId: unknown): string {
  if (typeof blockingPurchaseId === 'string' && PURCHASE_ID_SHAPE.test(blockingPurchaseId)) {
    return (
      "All of your cards are busy with your earlier purchases that haven't finished yet. Wait until one of them " +
      'finishes (check with get_purchase_status), then request this purchase again. No money was held for this one.'
    )
  }
  return NEXT_STEP_AGENT_CARD_RESTING
}
/** A purchase id as our API mints it: a ULID, 26 characters of Crockford base32. */
const PURCHASE_ID_SHAPE = /^[0-9A-HJKMNP-TV-Z]{26}$/
export const NEXT_STEP_AGENT_CARD_RESTING =
  'Your own card is resting and cannot be used for a new purchase right now. Call request_purchase again later with ' +
  'the same details — this purchase resumes. No money was held.'
export const NEXT_STEP_AWAIT_APPROVAL =
  "Call await_purchase_approval and keep calling it until the answer changes. Don't ask the person to write to you."
/**
 * The pay step, CONDITIONAL, in the product's words, byte for byte (SHAT-9099).
 *
 * 🔴 CONDITIONAL BECAUSE THE SAME ANSWER COMES BACK AFTER THE PAYMENT. Once the agent has paid, the purchase stays
 * payment_ready for hours or days, until the shop collects the money; a repeated request_purchase with the same key
 * (an idempotent replay) and a repeated await_purchase_approval answer exactly as before the payment. Nothing in
 * those answers says the card was used, so an unconditional «reveal_card and pay once» there is a path to a second
 * payment. The text therefore asks the agent first whether it has paid, and says what an unmoving status means.
 */
export const NEXT_STEP_PAY_IF_NOT_PAID =
  "If you haven't submitted payment for this purchase yet: fill the shop's form with get_checkout_customer and " +
  'get_checkout_cardholder, check the total, then reveal_card and pay once. ' +
  CANNOT_TYPE_THE_CARD +
  ' If you have submitted the payment, or aren\'t ' +
  'sure, do not pay again: check the shop\'s page and call get_purchase_status. After you pay, the status can stay ' +
  'payment_ready for hours or days until the shop collects the money; that does not mean the payment failed.'
export const NEXT_STEP_STILL_WAITING =
  "Call await_purchase_approval again now. Don't ask the person to write to you."

/**
 * SHAT-9099. `next_step` on still_waiting while the PERSON has not answered, in the product's words byte for byte,
 * with {n} = waited_seconds. Without a count (the answer names no time the purchase was requested)
 * NEXT_STEP_STILL_WAITING stands.
 */
export function nextStepWaitingForThePerson(waitedSeconds: number): string {
  return (
    `Still waiting for the person's answer (${waitedSeconds} s so far). ` +
    'Call await_purchase_approval again now; they answer in Shatale.'
  )
}

/** SHAT-9099. still_waiting with reason approved_getting_card: the person said yes, the card is being made. Byte for byte. */
export const NEXT_STEP_CARD_BEING_PREPARED =
  'The person approved. Shatale is getting the card ready; this takes seconds. Call await_purchase_approval again ' +
  "now. Don't ask the person anything."

/** The same, once the card has been prepared for CARD_TAKES_LONGER_MS or more (trackCardWait). Byte for byte. */
export const NEXT_STEP_CARD_TAKES_LONGER =
  'The person approved, but the card is taking longer than usual. Keep calling await_purchase_approval; ' +
  "don't ask the person to approve again."

/**
 * SHAT-9795. still_waiting with reason not_required_getting_card: nobody was asked and the card is being made. No
 * length of time in it: a card made for the purchase can take minutes. Byte for byte.
 */
export const NEXT_STEP_NO_APPROVAL_CARD_BEING_PREPARED =
  'No approval is needed. Shatale is getting the card ready. Call await_purchase_approval again now. ' +
  "Don't ask the person anything."

/** From this long on, a card being prepared is "taking longer than usual" (owner's word, SHAT-9099). */
export const CARD_TAKES_LONGER_MS = 60_000

/** still_waiting reason: the person approved and the card is being prepared (shatale-api, SHAT-9099). */
export const REASON_APPROVED_GETTING_CARD = 'approved_getting_card'

/** still_waiting reason: no question was put to the person and the card is being prepared (shatale-api, SHAT-9795). */
export const REASON_NOT_REQUIRED_GETTING_CARD = 'not_required_getting_card'

/**
 * Which wait a still_waiting answer is. The API says still_waiting for more than one thing:
 *   person — no reason, purchase pending_approval: the question is open and the person has not answered;
 *   card   — reason approved_getting_card: the person said yes, the card is being made (seconds);
 *   card_unasked — reason not_required_getting_card: nobody was asked, the card is being made;
 *   other  — anything else: a requirement not met yet (created, onboarding_required, kyc_required, …), an email the
 *            agent has to send (blocked / user_hint_email_required), a reason this release does not know. Nobody is
 *            being waited for there, so no count of time is said (owner, 11.12: "в остальных случаях не должно быть
 *            никаких минут").
 */
export type StillWaitingKind = 'person' | 'card' | 'card_unasked' | 'other'

function purchaseFieldOf(result: { purchase?: unknown }, key: string): unknown {
  const p = result.purchase
  return p !== null && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>)[key] : undefined
}

export function stillWaitingKindOf(result: { outcome: string; reason?: unknown; purchase?: unknown }): StillWaitingKind | undefined {
  if (result.outcome !== 'still_waiting') return undefined
  if (result.reason === REASON_APPROVED_GETTING_CARD) return 'card'
  if (result.reason === REASON_NOT_REQUIRED_GETTING_CARD) return 'card_unasked'
  if (result.reason === undefined && purchaseFieldOf(result, 'status') === 'pending_approval') return 'person'
  return 'other'
}

/**
 * SHAT-9099. ⚠️ A STILL_WAITING THAT READS THE SAME EVERY TIME IS READ AS A LOOP, AND THE AGENT STOPS WAITING.
 * MEASURED ON HERMES v1.0.0 (Jira SHAT-9099, comment 34515): its guard against repeated tool calls
 * (agent/tool_guardrails.py, threshold 3) appends "Do not repeat it … proceed with what you have" to the third tool
 * result in a row that is identical to the ones before, and that line beat our next_step; the agent gave up the
 * wait after ~2.5 minutes. The API's answer to a purchase nobody has answered yet is the same bytes every time.
 *
 * So the answer says what is TRUE AND DIFFERENT at each check, and nothing else:
 *   checked_at     — on every still_waiting: when this server received the API's answer, ISO 8601 UTC, by this
 *                    server's clock;
 *   waited_seconds — on the waits for the person and for the card only (see StillWaitingKind): whole seconds from the
 *                    purchase's created_at (written by the API) to checked_at. Only when created_at is a time and the
 *                    difference is not negative (a clock behind the API's is not a wait of less than nothing):
 *                    otherwise the field is absent, and nothing is put in its place.
 * Nothing random, no counter of our own. Both roads, hosted and stdio, answer through this. A key the API wrote itself
 * is kept as written.
 */
export function withWaitCounted<T extends { outcome: string; reason?: unknown; purchase?: unknown }>(
  result: T,
  checkedAtMs: number,
): T | (T & { waited_seconds?: number; checked_at: string }) {
  const kind = stillWaitingKindOf(result)
  if (kind === undefined) return result
  const out: Record<string, unknown> = { ...result }
  const createdAt = purchaseFieldOf(result, 'created_at')
  const createdMs = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN
  if (kind !== 'other' && !('waited_seconds' in out) && Number.isFinite(createdMs) && checkedAtMs >= createdMs) {
    out.waited_seconds = Math.floor((checkedAtMs - createdMs) / 1000)
  }
  if (!('checked_at' in out)) out.checked_at = new Date(checkedAtMs).toISOString()
  return out as T & { waited_seconds?: number; checked_at: string }
}

/**
 * SHAT-9099, SHAT-9162. How long the card of a purchase has been prepared, as of `nowMs`.
 *
 * FROM THE PERSON'S YES WHEN THE API SAYS IT. Since SHAT-9162 the API's still_waiting with reason
 * approved_getting_card carries `approved_at`: when the person approved, in UTC, read from the approved question's
 * row. When it is a time and not later than `nowMs`, the wait is `nowMs` minus it — so a restart, a second process,
 * or an agent that comes back a minute after the yes no longer counts the card from zero.
 *
 * OTHERWISE, WHAT THIS SERVER PROCESS HAS SEEN: from the first approved_getting_card it received for that purchase id
 * to `nowMs` — a LOWER bound, since another process or a restart starts its own count. That is the measure when the
 * API leaves `approved_at` out (an API before SHAT-9162, or a moment it could not read: the reason still stands), when
 * it is not a time, and when it is later than `nowMs` (this server's clock behind the API's is not a wait of less than
 * nothing). The first sighting is kept in every case, so the fallback never starts late. An entry goes when the
 * purchase answers anything else.
 */
const cardFirstSeenAt = new Map<string, number>()
const MAX_CARD_WAITS_TRACKED = 1024

/** The moment of the person's yes the API wrote (`approved_at`), in ms, or undefined when it is absent or not a time. */
function approvedAtMsOf(result: { approved_at?: unknown }): number | undefined {
  const at = result.approved_at
  const ms = typeof at === 'string' ? Date.parse(at) : Number.NaN
  return Number.isFinite(ms) ? ms : undefined
}

export function trackCardWait(
  purchaseId: string,
  result: { outcome: string; reason?: unknown; purchase?: unknown; approved_at?: unknown },
  nowMs: number,
): number | undefined {
  if (stillWaitingKindOf(result) !== 'card') {
    cardFirstSeenAt.delete(purchaseId)
    return undefined
  }
  let first = cardFirstSeenAt.get(purchaseId)
  // A clock set back is not a negative wait: the count starts again from now.
  if (first === undefined || first > nowMs) {
    if (first === undefined && cardFirstSeenAt.size >= MAX_CARD_WAITS_TRACKED) {
      const oldest = cardFirstSeenAt.keys().next().value
      if (oldest !== undefined) cardFirstSeenAt.delete(oldest)
    }
    first = nowMs
    cardFirstSeenAt.set(purchaseId, first)
  }
  const approvedMs = approvedAtMsOf(result)
  if (approvedMs !== undefined && approvedMs <= nowMs) return nowMs - approvedMs
  return nowMs - first
}

/** Tests only: forget every card wait seen. */
export function forgetCardWaits(): void {
  cardFirstSeenAt.clear()
}

/**
 * The fields of a purchase answer that say money has already moved, or that the card must not be used again. ANY of
 * them speaking — present with a value other than null, false or "" — takes the pay step away. In the API's own
 * names, as its purchase answers write them:
 *   money_not_collected   — the shop was paid by us and the person's hold was released (only beside payment_ready);
 *   money_may_have_moved  — after an approval a checkout was refused again: money may have gone (false is "no");
 *   last_checkout_refusal — a refusal of the card at checkout still stands;
 *   person_payment        — the person's payment for a purchase whose shop was paid by us (any state, "none" too);
 *   issuer_refusal        — the card issuer declined the purchase;
 *   parked_for_review     — a card lease of the purchase waits for review, and the hold stands;
 *   person_refund         — the money taken from the person's card is being returned, or was.
 * A value this release does not know counts as speaking: on money the safe reading of a word we cannot read is «stop».
 */
export const FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY = [
  'money_not_collected',
  'money_may_have_moved',
  'last_checkout_refusal',
  'person_payment',
  'issuer_refusal',
  'parked_for_review',
  'person_refund',
] as const

function speaks(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== ''
}

/**
 * Whether the answer leaves a pay step at all: the purchase is payment_ready — the status at which its card has been
 * issued and can still be used; `completed` also has a card, and has been paid with it — the API does not say it is
 * not ready (is_ready false), and none of FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY speaks.
 *
 * ⚠️ NOT `completed`. await_purchase_approval answers `approved` for a completed purchase too, and that one has been
 * paid: telling the agent to pay would be the second payment the order forbids.
 */
function leavesAPayStep(purchase: unknown): boolean {
  if (purchase === null || typeof purchase !== 'object' || Array.isArray(purchase)) return false
  const p = purchase as Record<string, unknown>
  if (p.status !== 'payment_ready') return false
  if (p.is_ready === false) return false
  return !FIELDS_THAT_TAKE_THE_PAY_STEP_AWAY.some((field) => speaks(p[field]))
}

/**
 * The answer of request_purchase with `next_step` after the API's own keys: wait on pending_approval; finish or cancel
 * the earlier purchase on blocked agent_card_busy (SHAT-9187); on payment_ready
 * the conditional pay step, unless the answer takes it away (leavesAPayStep); nothing otherwise. An idempotent replay
 * gets the same conditional text — that is what the condition is for. A `next_step` the API wrote itself is kept.
 */
export function withRequestNextStep(result: unknown, shopName?: string): unknown {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
  const r = result as Record<string, unknown>
  if ('next_step' in r) return result
  if (r.status === 'pending_approval' && endsTurnOnPending(r) && typeof r.purchase_id === 'string') {
    // SHAT-9472: the reason first, only for a second purchase at a shop with a shop to name; else the step alone.
    const reason =
      r.second_purchase_at_shop === true && typeof shopName === 'string' && shopName.trim() !== ''
        ? secondPurchaseAtShopReason(shopName.trim()) + ' '
        : ''
    return { ...r, next_step: reason + nextStepEndTurnOnPending(r.purchase_id) }
  }
  if (r.status === 'pending_approval') return { ...r, next_step: NEXT_STEP_AWAIT_APPROVAL }
  if (r.status === 'blocked' && r.block_reason === 'agent_card_busy') {
    return { ...r, next_step: nextStepAgentCardBusy(r.blocking_purchase_id) }
  }
  if (leavesAPayStep(r)) return { ...r, next_step: NEXT_STEP_PAY_IF_NOT_PAID }
  return result
}

/**
 * The answer of await_purchase_approval with `next_step` after the API's own keys — every key the API wrote,
 * `reason` among them, is kept as written. still_waiting: call again now, said for its kind (StillWaitingKind): the
 * person's wait with its count of seconds; the card's in seconds, or as taking longer once `cardWaitMs` (trackCardWait)
 * reaches CARD_TAKES_LONGER_MS; the card's nobody was asked about, with no time; any other with no time at all. approved: the conditional pay step, only when the
 * purchase in the answer leaves one (leavesAPayStep). Nothing on any other outcome.
 */
export function withAwaitNextStep<T extends { outcome: string; reason?: unknown; purchase?: unknown }>(
  result: T,
  cardWaitMs?: number,
): T | (T & { next_step: string }) {
  if ('next_step' in result) return result
  const kind = stillWaitingKindOf(result)
  if (kind === 'card') {
    const longer = cardWaitMs !== undefined && cardWaitMs >= CARD_TAKES_LONGER_MS
    return { ...result, next_step: longer ? NEXT_STEP_CARD_TAKES_LONGER : NEXT_STEP_CARD_BEING_PREPARED }
  }
  if (kind === 'card_unasked') return { ...result, next_step: NEXT_STEP_NO_APPROVAL_CARD_BEING_PREPARED }
  if (kind === 'person') {
    const n = (result as { waited_seconds?: unknown }).waited_seconds
    const counted = typeof n === 'number' && Number.isInteger(n) && n >= 0
    return { ...result, next_step: counted ? nextStepWaitingForThePerson(n) : NEXT_STEP_STILL_WAITING }
  }
  if (kind === 'other') return { ...result, next_step: NEXT_STEP_STILL_WAITING }
  if (result.outcome === 'approved' && leavesAPayStep(result.purchase)) {
    return { ...result, next_step: NEXT_STEP_PAY_IF_NOT_PAID }
  }
  return result
}

export interface PurchaseToolOptions {
  /**
   * Whether the active key is a sandbox key. NOT USED FOR A REFUSAL — SHAT-2611.
   *
   * This doc used to be the SHAT-1488 safety guard: "`POST /v1/purchases` is NOT sandbox-gated on
   * the backend, so a `sk_sandbox_*` key can otherwise reach a live, side-effectful path — we block
   * `request_purchase` client-side". SHAT-2373 changed that property of the backend. The endpoint
   * serves sandbox keys deliberately, the environment is stamped by the SERVER from the key, and
   * the money-movers resolve to sandbox implementations.
   *
   * The field stays only because both call sites pass it and a future decision may legitimately
   * want to know the mode. If nothing claims it, it should go: a plausible unused seam is an
   * invitation to re-wire the refusal it used to carry.
   */
  isSandbox: boolean
  /**
   * The HOSTED server. The person and the agent are the ones the request's token was granted
   * for, and the API takes them from the grant: request_purchase does not
   * ask for them, and the reads deprecate nothing and write nothing.
   */
  hosted?: boolean
}

// The same purchase without the two fields the grant decides. Derived from the one schema, so a
// rule added to an amount or a currency cannot hold on one server and not on the other.
const hostedRequestPurchaseSchema = requestPurchaseSchema
  .omit({ publisher_user_id: true, agent_id: true })
  .superRefine(checkAmountInItsCurrency)

export function createPurchaseTools(client: ShataleClient, options: PurchaseToolOptions): ToolModule {
  const hosted = options.hosted === true
  return {
    tools: [
      {
        name: 'request_purchase',
        title: 'Starts a purchase request for approval.',
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        description:
          // NOT "executes the payment" — that was the description until SHAT-2683, and no branch of
          // the backend does it. RequestPurchase answers with a STATUS, and the reachable ones
          // include onboarding_required, delegation_required, blocked, pending_approval and failed
          // (apps/api/internal/purchases/service.go). Even payment_ready only means a card was
          // issued; paying at the merchant is still the agent's own step. An agent told the call
          // executes the payment reports success on a purchase that is waiting for a human.
          //
          // SHAT-9099: the order of the whole purchase comes first (REQUEST_PURCHASE_ORDER). The sentence that
          // said the order in one step here — at payment_ready "paying at the merchant is the next step" — is
          // gone: the order says what comes after payment_ready, and that sentence skipped the form and the card.
          REQUEST_PURCHASE_ORDER +
          'Request a purchase on behalf of a user. Shatale checks it against the spending policies ' +
          'and answers with a STATUS to act on — it does not complete the payment. The answer may ' +
          'say the user must finish onboarding, that a delegation is missing, that policy blocked ' +
          'it, or that it is waiting for approval. If the goods are ' +
          'physical, pass requires_shipping: true. When the person has no shipping address on file ' +
          'the answer is blocked with block_reason shipping_address_required, state action_required, ' +
          'requirements [{type: shipping_address, status: missing}] and a next_action of type ' +
          'open_url — the page where the person adds an address. No money ' +
          'moves until an address exists. An address in this request is refused; ' +
          'once the purchase is payment_ready, get_shipping_address returns it.',
        inputSchema: {
          type: 'object',
          properties: {
            publisher_user_id: {
              type: 'string',
              description: 'The publisher-side user ID who is making the purchase',
            },
            agent_id: {
              type: 'string',
              description: 'Identifier for the AI agent making the request',
            },
            merchant: {
              type: 'string',
              description: 'Merchant name or domain (e.g. "amazon.com")',
            },
            amount: {
              type: 'number',
              description: 'Purchase amount in major currency units (e.g. 49.99 for $49.99)',
            },
            currency: {
              type: 'string',
              description: 'ISO 4217 currency code (e.g. "USD", "EUR")',
            },
            description: {
              type: 'string',
              description: 'Human-readable description of what is being purchased',
            },
            user_hint: {
              type: 'object',
              description: 'Optional user data to pre-fill registration (unverified — user must confirm)',
              properties: {
                email: { type: 'string', description: 'User email address' },
                name: { type: 'string', description: 'User full name' },
                phone: { type: 'string', description: 'User phone number' },
                country: { type: 'string', description: 'User country (ISO 3166-1 alpha-2)' },
              },
            },
            requires_shipping: {
              type: 'boolean',
              description:
                'Set true when the purchase is for physical goods that must be delivered. Shatale ' +
                'then needs the person\'s shipping address before any money moves, and answers ' +
                'blocked/shipping_address_required with an open_url when there is none. A boolean ' +
                'only: address fields are not accepted here and the API rejects them.',
            },
            idempotency_key: {
              type: 'string',
              description:
                'Unique key for idempotent requests. If omitted, a new key is made for each call; the key ' +
                'used comes back as idempotency_key in the answer and in an error. If you repeat a purchase ' +
                'after a network error or a timeout, pass that idempotency_key: the SAME purchase is ' +
                'returned instead of a second one.',
            },
          },
          required: ['publisher_user_id', 'agent_id', 'merchant', 'amount', 'currency', 'description'],
        },
      },
      {
        name: 'get_purchase_status',
        title: 'Returns the status of a purchase.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description: 'Get the current status of a purchase request by its ID.',
        inputSchema: {
          type: 'object',
          properties: {
            purchase_id: {
              type: 'string',
              description: 'The purchase request ID returned by request_purchase',
            },
            publisher_user_id: PUBLISHER_USER_ID_PROPERTY,
          },
          required: ['purchase_id'],
        },
      },
      {
        name: 'await_purchase_approval',
        title: 'Waits for the person to approve or decline a purchase.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        description:
          'Wait for the person to answer a purchase that needs their approval, instead of polling. ' +
          'Returns approved, declined, expired, ended — ' +
          AWAIT_STILL_WAITING_SENTENCE +
          ' ' +
          AWAIT_APPROVED_GETTING_CARD_SENTENCE +
          ' ' +
          AWAIT_NOT_REQUIRED_GETTING_CARD_SENTENCE +
          ' ended means there will be no answer: the purchase was ' +
          'cancelled, abandoned or failed, its payment hold expired, or it was stopped without the person ' +
          'being asked; its reason field ' +
          'says which; ended is not a decline. approved with reason ' +
          'not_required means the publisher\'s policy allowed the purchase and the person was never asked; ' +
          'approved without a reason means the person approved it. Only approved means approved: treat ' +
          'any other outcome, including one not listed here, as not approved. It reads ' +
          'the decision; calling it never changes the purchase, and get_purchase_status keeps working ' +
          'alongside it.',
        inputSchema: {
          type: 'object',
          properties: {
            purchase_id: {
              type: 'string',
              description: 'The purchase request ID returned by request_purchase',
            },
            publisher_user_id: PUBLISHER_USER_ID_PROPERTY,
          },
          required: ['purchase_id'],
        },
      },
      {
        name: 'cancel_purchase',
        title: 'Cancels a purchase request.',
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        description: 'Cancel a pending purchase request. Only works for purchases not yet executed.',
        inputSchema: {
          type: 'object',
          properties: {
            purchase_id: {
              type: 'string',
              description: 'The purchase request ID to cancel',
            },
            reason: {
              type: 'string',
              description: 'Reason for cancellation (optional but recommended)',
            },
            publisher_user_id: PUBLISHER_USER_ID_PROPERTY,
          },
          required: ['purchase_id'],
        },
      },
    ],
    handlers: {
      request_purchase: async (args) => {
        // F-003: Validate input with zod
        const parsed = hosted
          ? hostedRequestPurchaseSchema.safeParse(args)
          : checkedRequestPurchaseSchema.safeParse(args)
        if (!parsed.success) {
          return textResult(`Invalid input: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join(', ')}`, true)
        }
        // ⚠️ THE REFUSAL THAT USED TO LIVE HERE OUTLIVED THE SERVER IT CITED — SHAT-2611.
        //
        // It said, in as many words: "SHAT-1488 safety guard. /v1/purchases is NOT sandbox-gated on
        // the backend, so a sk_sandbox_* key could otherwise reach a live, side-effectful path (real
        // ledger/outbox)." That was TRUE when it was written, and it was recorded as a PROPERTY OF
        // THE SERVER rather than as a measurement with a date.
        //
        // SHAT-2373 changed exactly that property, and said why in the API's own guard: "/v1/purchases
        // now serves sandbox keys DELIBERATELY — a sandbox key creating and cancelling a purchase
        // through the SAME public contract an outsider uses IS the product (a privileged
        // /v1/sandbox/purchases bypass is exactly what the ticket forbids)." The environment is
        // stamped from the KEY, never the body; every money-mover takes its implementation from the
        // environment resolver, so no real money moves and no real card is issued; and both
        // properties are guarded (TestEveryMoneyMoverTakesItsImplFromTheResolver, and the
        // cross-environment scoping guard).
        //
        // So the client was refusing on the strength of a sentence about a server that no longer
        // behaves that way — and refusing the one call a publisher has to make first.
        //
        // ⚠️ AND ITS ADVICE POINTED THE WRONG WAY, WHICH IS THE PART WORTH REMEMBERING. The refusal's
        // suggested_fix told the caller to escape the sandbox by switching to a live key together with
        // the two production money switches. It pushed a caller toward REAL MONEY to escape a sandbox
        // that had been safe by construction for months. A protection whose escape hatch is more
        // dangerous than the thing it protects against is worse than no protection: it is read as
        // guidance. (The exact wording is not reproduced here on purpose — this comment ships in the
        // published package, and a recipe quoted verbatim is a recipe someone can follow.)
        // SHAT-9503: the key is fixed HERE, before anything is sent, so the agent is told the key that went out in
        // the POST — on success and on any error after this line. The caller's own key wins; otherwise a new one.
        const idempotencyKey = parsed.data.idempotency_key || newPurchaseIdempotencyKey()
        try {
          const input = parsed.data
          // Absent in the hosted server: the API takes both from the grant, and none is sent.
          const named = input as { publisher_user_id?: string; agent_id?: string }
          const result = await client.requestPurchase({
            publisher_user_id: hosted ? undefined : named.publisher_user_id,
            agent_id: hosted ? undefined : named.agent_id,
            merchant: input.merchant,
            amount: input.amount,
            currency: input.currency,
            description: input.description,
            user_hint: input.user_hint,
            idempotency_key: idempotencyKey,
            requires_shipping: input.requires_shipping,
          })
          // PCI: never surface raw PAN/CVV into the agent context.
          return jsonResult(withIdempotencyKeySent(withRequestNextStep(withSecondPurchaseAtShopNoted(result), input.merchant), idempotencyKey))
        } catch (err) {
          return errorResult(err, 'purchase_failed', { idempotency_key: idempotencyKey })
        }
      },

      /**
       * ⚠️ THE WAIT THE AGENT SEES IS SEVERAL BOUNDED WAITS UNDERNEATH, AND THAT IS NOT A TRICK.
       * The API answers within its own budget and says `still_waiting`; this loops. The 30s bound
       * SECURITY.md promises on every API call stays true word for word, and the agent still makes
       * ONE tool call instead of about thirty.
       *
       * ⚠️ HOW LONG IT MAY LOOP IS THE HOST'S DECISION, NOT OURS. A progress notification resets the
       * client's request timeout only when the client asked for progress AND enabled
       * `resetTimeoutOnProgress`. Without a token nobody is listening and the SDK's 60s default
       * stands, so this finishes inside it. With one, it waits longer — and still stops, because a
       * tool that never returns is a tool that cannot be retried.
       *
       * 🔴 AND ON THE HOSTED SERVER A TOKEN BUYS NOTHING (SHAT-9094). Its answer is one JSON document
       * (hosted/transport.ts, enableJsonResponse): a progress notification never reaches the wire, the
       * connection carries nothing until the tool returns, and the load balancer cuts it at 60 s. So
       * there the wait is the short one whatever the client sent.
       *
       * 🔴 THE WINDOW IS CHECKED BEFORE A CALL, NOT AFTER AN ANSWER (SHAT-9094). A call is begun only if,
       * run to the client's own bound on one request, it still ends inside the window. Checked after an
       * answer, the window bounded when the last call BEGAN, and the answer left up to a whole call later.
       *
       * Either way it ends by RETURNING still_waiting rather than failing. The outcome is read from
       * the purchase, never consumed, so calling again loses nothing.
       */
      await_purchase_approval: async (args, ctx) => {
        const id = requireId(args, 'purchase_id')
        if (!id.ok) return id.result
        // SHAT-4788: the person, read ONCE per call (one stderr line, not one per poll below).
        const who = readPerson(args, 'await_purchase_approval', id.value, hosted)
        if (!who.ok) return who.result

        // The long wait only where progress reaches a client that listens for it; otherwise the short one, under the
        // shortest timeout on the path. Neither number is a preference: see SHORT_WAIT_MS and LONG_WAIT_MS.
        const windowMs = !hosted && ctx?.hasProgressToken === true ? LONG_WAIT_MS : SHORT_WAIT_MS
        // A monotonic clock: the wall clock can be set back or forward while the wait runs.
        const endsBy = performance.now() + windowMs
        const perCallMs = perCallLimitOf(client)
        // Both roads, hosted and stdio, answer through here: the count is not a property of either (SHAT-9099).
        const answer = (
          result: { outcome: string; reason?: string; purchase?: unknown },
          checkedAtMs: number,
          cardWaitMs: number | undefined,
        ) =>
          markServedWithoutPerson(
            jsonResult(withAwaitNextStep(withWaitCounted(withUnknownOutcomeNamed(result), checkedAtMs), cardWaitMs)),
            'await_purchase_approval',
            who.person,
            hosted,
          )

        try {
          for (;;) {
            const startedAt = performance.now()
            const result = await client.awaitPurchaseApproval(id.value, who.person)
            // The wall clock, not the monotonic one above: this is compared with the API's created_at and shown.
            const checkedAtMs = Date.now()
            // Every answer of the API counts, not only the one the agent gets: the card may be seen earlier in a call.
            const cardWaitMs = trackCardWait(id.value, result, checkedAtMs)
            if (result.outcome !== 'still_waiting') return answer(result, checkedAtMs, cardWaitMs)
            await ctx?.reportProgress('waiting for the account holder to answer')

            // The pace is OURS, not the far side's — see MIN_POLL_INTERVAL_MS above.
            const elapsed = performance.now() - startedAt
            if (elapsed < MIN_POLL_INTERVAL_MS) {
              await new Promise((r) => setTimeout(r, MIN_POLL_INTERVAL_MS - elapsed))
            }
            // Before the next call: one that could still be running when the window ends is not begun. Not a
            // failure — nobody has answered yet, and saying so, callable again, keeps this honest when the
            // host gives us less time than the person takes.
            if (performance.now() + perCallMs > endsBy) return answer(result, checkedAtMs, cardWaitMs)
          }
        } catch (err) {
          return errorResult(err, 'await_approval_failed')
        }
      },

      get_purchase_status: async (args) => {
        const id = requireId(args, 'purchase_id')
        if (!id.ok) return id.result
        const who = readPerson(args, 'get_purchase_status', id.value, hosted)
        if (!who.ok) return who.result
        try {
          const result = await client.getPurchaseStatus(id.value, who.person)
          // PCI: redaction is the client's guarantee (see redact.ts), applied inside
          // ShataleClient.request rather than at four call sites.
          //
          // ⚠️ THIS COMMENT USED TO SAY THE GET "advances the state machine and can itself issue a
          // card", AND THAT STOPPED BEING TRUE IN SHAT-2781. A read no longer moves the purchase:
          // the approve button drives it. Corrected rather than deleted, because it was the reason
          // this line existed and the next reader deserves to know the reason changed.
          return markServedWithoutPerson(jsonResult(result), 'get_purchase_status', who.person, hosted)
        } catch (err) {
          return errorResult(err, 'purchase_status_failed')
        }
      },

      cancel_purchase: async (args) => {
        const id = requireId(args, 'purchase_id')
        if (!id.ok) return id.result
        const who = readPerson(args, 'cancel_purchase', id.value, hosted)
        if (!who.ok) return who.result
        try {
          const result = await client.cancelPurchase(
            id.value,
            args.reason ? String(args.reason) : undefined,
            who.person,
          )
          // Belt-and-braces: cancel's response also carries the payment block.
          return markServedWithoutPerson(jsonResult(result), 'cancel_purchase', who.person, hosted)
        } catch (err) {
          return errorResult(err, 'purchase_cancel_failed')
        }
      },
    },
  }
}
