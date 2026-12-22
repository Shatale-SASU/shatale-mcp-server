import { scrubRevealedValues } from './revealed-pans.js'
import { jsonResult, type ToolCallResult } from './types.js'

/**
 * SHAT-1463: structured error envelope surfaced to the calling agent.
 *
 * Every tool error is reported as `{ error: { code, message, suggested_fix, request_id? } }`
 * so the LLM gets a stable machine-readable `code` plus an actionable `suggested_fix` instead of an
 * opaque prose string. Raw upstream bodies are never echoed — the messages are fixed, leak-safe text.
 *
 * /!\ AND `request_id` IS THE HANDLE BACK TO THE RECORD OF THIS CALL, which is the whole of
 * SHAT-1468 and the thing 1469/1470 are the same subject as.
 *
 * The backend has always sent it: `writeErrorCtx` (apps/api/api/v1/authorizations.go) puts
 * `request_id` in every error body, and on a REDACTED 5xx it mints a correlation id specifically so
 * the message the client sees can be stripped while the real detail stays findable in the server log
 * (`logRedactedError`). client.ts threw the whole body away, so the one field that existed to make a
 * failure traceable never left the process.
 *
 * /!\ AND READING IT DOES NOT WEAKEN THE REDACTION, WHICH IS THE OBJECTION TO ANSWER. The rule is
 * "upstream error DETAIL never reaches the agent", and it is kept by extracting exactly one field by
 * name and discarding the rest of the body unread — never `error`, never `detail`, never a message.
 * An id is a pointer to a record; the detail stays where only a person with access can read it.
 * Widening this whitelist re-opens the leak that `publicErrorMessage` exists to close.
 */
export interface StructuredError {
  code: string
  message: string
  suggested_fix: string
  /** The server-side correlation id for THIS call, when the backend sent one. */
  request_id?: string
  /** SHAT-6291: where to send the person, when the API names one (open_url only). */
  next_action?: { type: 'open_url'; url: string }
  /**
   * SHAT-8390: THE ONE SENTENCE OF UPSTREAM PROSE THIS CLIENT CARRIES, AND WHY IT IS NOT A BREACH
   * OF THE RULE AT THE TOP OF THIS FILE.
   *
   * That rule — «a detail of somebody else's error never reaches the agent» — is about prose the
   * server did not mean to publish: messages, details, driver strings. `person_message` is the
   * opposite: a sentence the API writes FOR THE PERSON, agreed in advance, and carried only for
   * codes that declare they have one. It is never read as advice and never merged into `message`
   * or `suggested_fix` — those stay OUR words, written for the agent. It rides in a field of its
   * own so an app can show it to the person, and `extractPersonMessage` refuses anything that is
   * not one plain, bounded, single-line string.
   */
  person_message?: string
  /**
   * SHAT-9503: the idempotency key THIS CLIENT SENT with the request that failed (request_purchase only), so the
   * agent can repeat the purchase under it after a network error, a timeout or a 5xx and get the same purchase back
   * instead of a second one.
   *
   * ⚠️ IT IS OUR VALUE, NOT THE SERVER'S, AND THAT IS WHY IT DOES NOT BREACH THE RULE AT THE TOP OF THIS FILE. The
   * rule keeps upstream DETAIL away from the agent. This field is never read from an upstream body: ShataleApiError
   * has no such field and nothing in this file extracts one, so an API answer cannot put a key here. It is set by
   * {@link errorResult} from what the tool put in the POST, last, after the rest of the envelope is built.
   */
  idempotency_key?: string
}

export class ShataleApiError extends Error {
  readonly code: string
  readonly suggested_fix: string
  readonly request_id?: string
  readonly next_action?: { type: 'open_url'; url: string }
  readonly person_message?: string

  // 🔴 EVERY TEXT OF AN ERROR IS SCRUBBED HERE, IN THE CONSTRUCTOR, AND NOT AT THE PLACES THAT BUILD ONE.
  //
  // The not-found message interpolates the path, and the path interpolates the caller's id: a caller that
  // passes a revealed number as a purchase id was told «Resource not found (GET /v1/purchases/4242…).»
  // The error branch never meets the response scrub, so the number came back by this door while every
  // other one was shut (second hand on #142, blocker 3).
  //
  // Fixing mapHttpError alone would have left the next builder of an error to leak again — the same
  // argument reveal.ts makes about the response scrub, and log-value.ts about stderr. One door each.
  // `person_message` is included: it is an upstream string passed to the agent verbatim, which the
  // review named as a tail of its own.
  constructor(err: StructuredError) {
    super(scrubRevealedValues(err.message))
    this.name = 'ShataleApiError'
    this.code = err.code
    this.suggested_fix = scrubRevealedValues(err.suggested_fix)
    this.request_id = err.request_id === undefined ? undefined : scrubRevealedValues(err.request_id)
    // The url too: it is built from upstream data and can carry a caller's id —
    // `https://…/purchases/4242…` — and it is handed to the agent to open.
    this.next_action =
      err.next_action === undefined
        ? undefined
        : { ...err.next_action, url: scrubRevealedValues(err.next_action.url) }
    this.person_message =
      err.person_message === undefined ? undefined : scrubRevealedValues(err.person_message)
  }

  toStructured(): StructuredError {
    const out: StructuredError = { code: this.code, message: this.message, suggested_fix: this.suggested_fix }
    if (this.request_id) out.request_id = this.request_id
    if (this.next_action) out.next_action = this.next_action
    if (this.person_message) out.person_message = this.person_message
    return out
  }
}

/**
 * Pull ONLY the correlation id out of an upstream error body.
 *
 * A whitelist of one field, by name. Everything else in that body is upstream detail and must not
 * be read, let alone forwarded — see the note above. Returns undefined for anything that is not a
 * plain non-empty string, so a hostile or malformed body cannot smuggle an object or a novel through
 * this field.
 */
/**
 * SHAT-3362: КОДЫ ЧУЖИХ ОТКАЗОВ, КОТОРЫЕ МЫ СОГЛАСИЛИСЬ ДОНОСИТЬ ДОСЛОВНО.
 *
 * Почему это НЕ расширение белого списка из шапки файла. Правило там — «деталь чужой ошибки
 * никогда не доходит до агента», и оно про СОДЕРЖИМОЕ: message, detail, прозу, которую сервер не
 * собирался публиковать. Код — не содержимое. Это значение из ЗАКРЫТОГО списка, о котором обе
 * стороны договорились заранее, и переслать его можно, не прочитав ни одного чужого предложения.
 *
 * /!\ И СПИСОК ЗАКРЫТ ИМЕННО ПОЭТОМУ. Код, которого здесь нет, отбрасывается — вместе со всем
 * телом, как и раньше. Пропусти мы любой код, и сервер (или тот, кто им притворился) получил бы
 * канал в сообщение агента, а это ровно та утечка, которую закрывает publicErrorMessage.
 *
 * 🔴 И ВТОРОЕ, ЧТО ОБЯЗАНО СТОЯТЬ ЗДЕСЬ, А НЕ ВЫЯСНЯТЬСЯ ПОТОМ: СЛОВАРЬ ЖИВЁТ В ТРЁХ МЕСТАХ,
 * И НИЧТО НЕ ПРОВЕРЯЕТ, ЧТО ОНИ СОВПАДАЮТ. Здесь (FORWARDED_CODES), в перечне Error.code
 * спецификации API и в её же error_redact.go. Половины лежат в РАЗНЫХ РЕПОЗИТОРИЯХ, поэтому
 * «прогнать пару» нечем: добавят код на стороне API, забудут здесь — и отказ МОЛЧА вернётся в
 * общий конверт «проверь id», а ОБА репозитория останутся зелёными, потому что каждый честно
 * меряет свою половину. Заведено отдельным тикетом, а не залатано на месте.
 *
 * ⚠️ И ТЕКСТ СОВЕТА НИЖЕ — ВТОРАЯ КОПИЯ. У API для того же кода своя формулировка, и на этом пути
 * побеждает ЭТА: клиент не пересылает чужую прозу по построению. Тексты различаются НАМЕРЕННО —
 * серверный отвечает человеку, читающему JSON, здешний отвечает агенту, выбирающему следующий
 * вызов. Пересылать серверный нельзя, это вернуло бы утечку. Но безымянная вторая копия — то, из-за
 * чего сегодня дважды разъехался гид издателя, поэтому она названа здесь. ПРАВИТЬ ОБА.
 *
 * Первый житель списка: песочная покупка не раскрывает PAN. Отказ написан по имени намеренно
 * (SHAT-2373), потому что голое «не найдено» читается как сломанная интеграция и отправляет
 * песочного интегратора повторять на ЖИВОМ ключе. Наш собственный конверт «проверь id в пути»
 * уничтожал это предупреждение и отправлял читателя ровно туда, где всё было верно.
 */
const FORWARDED_CODES: Record<string, { message: string; suggested_fix: string }> = {
  // An agent_id that names no agent of this publisher in this environment: POST /v1/sandbox/users
  // (404) and POST /v1/purchases (400). Without this entry the first reached the agent as the route
  // 404 of a constant path — «nothing in your request is wrong», which is false: the agent_id is
  // wrong — and the second as «API request failed (HTTP 400)», with nothing to act on. This
  // suggested_fix is the SANDBOX one; a key that is not a sandbox key gets KEY_DEPENDENT_FIX below,
  // because sandbox_create_agent does not exist for it.
  agent_not_found: {
    message: 'agent does not exist',
    suggested_fix: 'Create the agent first with sandbox_create_agent, then pass its id here.',
  },
  // 403 from the publisher account gate: the account of the publisher this key belongs to is stopped.
  // Without these entries both reached the agent as the generic 403 envelope («check the ids and the
  // key's scope»), which sends it after a key that is fine and lets it tell the person their own
  // account is at fault. Two codes, because the next step differs: a suspension is lifted by support
  // and the same key works again; a closure is final.
  publisher_suspended: {
    message: "This service's Shatale account is suspended, so it can't make purchases right now.",
    suggested_fix:
      "The key and ids are correct: don't change the key and don't retry. Tell the person this service " +
      "can't buy through Shatale right now, and that nothing is wrong with their own account or card.",
  },
  publisher_closed: {
    message: "This service's Shatale account is closed, so it can no longer make purchases.",
    suggested_fix:
      "The key and ids are correct, but this won't change: don't change the key and don't retry. Tell the " +
      "person this service can no longer buy through Shatale, and that nothing is wrong with their own " +
      'account or card.',
  },
  // SHAT-9299/SHAT-9306 (409 on GET /v1/purchases/{id}/card-credentials). The API counts the card's reveals per
  // purchase — the first and up to three more, within 30 minutes of the first, each after a live issuer check.
  // Without these entries the agent saw the generic 409 envelope, which ends in «then retry» — the repeat these
  // refusals exist to stop. Words: the product owner's, 15.12.2026.
  card_reveal_limit_reached: {
    message: "This purchase's card has already been handed out the maximum number of times, so it is not handed out again.",
    suggested_fix:
      "Do not retry. Tell the person the card for this purchase can't be given again; if they still want it, " +
      'cancel this purchase and request a new one.',
  },
  card_reveal_window_closed: {
    message:
      'The card for this purchase can only be handed out again within 30 minutes of the first time, and that ' +
      'time has passed.',
    suggested_fix:
      "Do not retry. Tell the person the card for this purchase can't be given again; if they still want it, " +
      'cancel this purchase and request a new one.',
  },
  card_reveal_spend_seen: {
    message: "This purchase's card may already have been used to pay, so it is not handed out again.",
    suggested_fix:
      'Do not pay again. Call get_purchase_status to see whether the payment went through, and tell the person ' +
      'what it says.',
  },
  // SHAT-9309 (409 on the same door). The card is being handed out to another request right now — the loser of a
  // race of two first reveals is refused before the issuer is asked; and a card Shatale has taken out of use.
  card_reveal_in_progress: {
    message: "Another request is getting this purchase's card right now, so this request did not get it.",
    suggested_fix:
      'Do not retry right away. Wait a moment, then call get_purchase_status; if the purchase still needs paying, ' +
      'ask for the card again.',
  },
  card_reveal_held_by_staff: {
    message: "Shatale has taken this purchase's card out of use, so it is not handed out.",
    suggested_fix:
      "Do not retry and do not pay another way. Tell the person this purchase can't be paid right now; they can see " +
      'it in the Shatale app.',
  },
  sandbox_no_pan: {
    message: 'A sandbox purchase does not reveal a PAN.',
    suggested_fix:
      'Use the last4 returned by the create call. Do NOT retry this on a live key — the sandbox ' +
      'refuses on purpose, and the id in your path is correct.',
  },
  // SHAT-8325 (409 on POST /v1/purchases). Money was taken from the person's card for an earlier
  // purchase that did not go through and is not resolved yet, so the API charges nothing new to that
  // card. Without this entry the agent saw the generic 409 envelope, which ends in «then retry» —
  // the exact repeat this refusal exists to stop. Words: product copy, SHAT-8325 comment 31901. They do NOT
  // mention «another card»: that is an invitation to try again by another path, beside a sentence
  // that forbids suggesting a retry.
  unresolved_payment_on_a_failed_purchase: {
    message:
      'An earlier payment on this card for a purchase that did not go through is not resolved yet, ' +
      'so no new purchase is charged to this card.',
    suggested_fix:
      'Do not retry, under this key or a new one — the answer stays the same until that payment is ' +
      'resolved. Nothing was created or held. Tell the person that an earlier payment on this card ' +
      'needs to be sorted out with support, and do not suggest trying the purchase again.',
  },
  // SHAT-8390 (409 on GET /v1/purchases/{id}/card-credentials). The open checkout page charges in a
  // currency other than the one the merchant priced this purchase in, so the card is NOT handed out.
  // Two codes, because what happened to the money differs, and the person must not be told the wrong
  // one — hence `person_message`, the API's sentence for them, carried beside our own words.
  //
  // 🔴 WITHOUT THESE ENTRIES THE REFUSAL ARRIVED AS THE GENERIC 409 ENVELOPE, whose advice ends in
  // «then retry» — measured by the second hand on this very branch. That is the exact repeat the gate
  // exists to stop, and on the _hold_stands case a retry WITHOUT page_currency is served by
  // compatibility, so the envelope was an instruction to walk around the gate.
  currency_mismatch_purchase_canceled: {
    message:
      'The checkout page charges in a different currency than this purchase was priced in. The card ' +
      'was not revealed and the purchase has been cancelled.',
    suggested_fix:
      'Do not retry this reveal, with or without page_currency — the purchase is cancelled and no card ' +
      'will be handed out for it. Nothing was taken from the person. If the shop really does charge in ' +
      'that currency, a new purchase has to be requested at that currency and price.',
  },
  currency_mismatch_hold_stands: {
    message:
      'The checkout page charges in a different currency than this purchase was priced in. The card was ' +
      'not revealed, and the purchase could NOT be cancelled because a payment on it may already be in ' +
      'progress.',
    suggested_fix:
      'Do not retry this reveal, and do not retry it without page_currency — that would walk around the ' +
      'check rather than pass it. Do not start a new purchase for the same thing until this one is ' +
      'resolved: money may be in flight on it. Tell the person the purchase could not be paid and that ' +
      'the amount is still reserved on their card; where this refusal carries a person_message, use its ' +
      'words.',
  },
  // SHAT-8390 CONVERT (409 on the same reveal). The page charges in another currency and the API could
  // not turn the merchant's price into a safe spending limit in it, so the card was NOT issued and the
  // purchase was cancelled with its hold released — the API sends this code ONLY after the cancel went
  // through (a cancel that did not answers currency_mismatch_hold_stands). The contract has carried the
  // code since #136; until this entry the refusal reached the agent as the generic 409 «then retry».
  page_currency_not_convertible: {
    message:
      'The checkout page charges in a currency that could not be converted into a safe spending limit ' +
      'for this purchase. The card was not issued and the purchase has been cancelled.',
    suggested_fix:
      'Do not retry this reveal, with or without page_currency — the purchase is cancelled and no card ' +
      'will be handed out for it. Nothing was taken from the person and nothing is held. Tell the person ' +
      'the purchase could not be paid; where this refusal carries a person_message, use its words.',
  },
  // 10804 step 2 (410 on the purchase doors). The agent's spending policy is archived: a state that does
  // not end by itself, and not a read failure (that one is not forwarded and keeps the generic envelope).
  // Without this entry the refusal reached the agent as the generic envelope, whose advice ends in «then
  // retry» — and a retry here never succeeds. The agent cannot give itself a policy, so the advice is to
  // tell the person. Words: product copy, 02.12.2026, written for the agent; the API's own suggestedFix for the
  // same code speaks to the publisher reading JSON and is deliberately different. EDIT BOTH.
  policy_archived: {
    message: "This agent's spending policy has been archived, so it can't make purchases.",
    suggested_fix:
      "Don't retry. Tell the person you act for that this agent's publisher needs to give it a new policy or remove the agent.",
  },
  // 422 from POST /v1/purchases while spending for personal accounts is switched off. Without this entry it
  // reached the agent as the generic envelope — «API request failed (HTTP 422)… check your API key and request
  // parameters, then retry» — so the agent neither learned that nothing was charged nor that a retry cannot
  // succeed. Words: the API's own `error` and `suggested_fix` for this code, byte for byte.
  personal_spending_unavailable: {
    message: "Spending for personal accounts isn't switched on yet, so this purchase wasn't made. Nothing was charged.",
    suggested_fix: "Don't retry: this account can't spend yet. Tell the person their purchase wasn't made and nothing was charged.",
  },
  // SHAT-9239 (409 on DELETE /v1/purchases/{id}). The cancel is refused because money for the purchase is already
  // moving — the card may already have been charged, or the shop was paid. Without this entry the refusal reached the
  // agent as «API request failed (HTTP 409)… Check your API key and request parameters, then retry», and Hermes retried
  // a cancel that meets the same refusal every time (night of 14.12.2026, case 4a). The API carries what Shatale said
  // for the person under person_message. suggested_fix: product copy, verbatim (SHAT-9239, 15.12.2026); the API's
  // suggestedFix for this code is the same sentence. EDIT BOTH.
  cancel_refused_money_in_flight: {
    message: "This purchase can't be cancelled now: money for it is already moving.",
    suggested_fix:
      "Do not retry the cancel. Money for this purchase is already moving, so it can't be cancelled now. " +
      'Tell the person what Shatale said; they can follow the purchase in the Shatale app.',
  },
  // SHAT-9459 (409 on DELETE /v1/purchases/{id}). The cancel cannot finish RIGHT NOW: the pass that completes a cancel
  // over a live card lease is not running. Nothing was cancelled, the hold stands, and the same cancel can go through
  // later — NOT final. Without this entry it reached the agent as the generic «API request failed (HTTP 409)», which a
  // client reads as the final refusal above, and the person was told the purchase could not be cancelled. The API
  // carries what Shatale said for the person under person_message. suggested_fix: the API's suggestedFix for this code
  // is the same sentence. EDIT BOTH.
  cancel_deferred_try_later: {
    message: "This purchase can't be cancelled right now; nothing has changed and the purchase is still active.",
    suggested_fix:
      "Nothing was cancelled and the purchase's hold still stands; this is not a final refusal. Try the cancel " +
      'again later. Tell the person what Shatale said; do not tell them the purchase was cancelled or that it cannot be.',
  },
}

/**
 * SHAT-8390: the codes whose body carries a sentence written for the PERSON. A closed list of its
 * own, deliberately NOT a property of every forwarded code: carrying prose is an exception that each
 * code earns, not a default a future entry inherits by being added above.
 */
const CODES_WITH_A_PERSON_MESSAGE = new Set([
  'currency_mismatch_purchase_canceled',
  'currency_mismatch_hold_stands',
  'page_currency_not_convertible',
  // SHAT-9239: the refused cancel — «Tell the person what Shatale said» needs what Shatale said.
  'cancel_refused_money_in_flight',
  // SHAT-9459: the deferred cancel — «Tell the person what Shatale said» needs what Shatale said.
  'cancel_deferred_try_later',
])

/** The longest person_message carried. The product copy's longest sentence set is ~290 characters; this is room, not a target. */
const PERSON_MESSAGE_MAX = 600

/**
 * What disqualifies a person_message from being ONE PLAIN LINE.
 *
 * 🔴 THE FIRST VERSION OF THIS SAID "no control characters" AND MEANT \u0000-\u001f\u007f, WHICH IS NOT
 * THE SAME CLAIM (second hand, 16.11.2026). Two families walked straight through it:
 *   - U+2028 LINE SEPARATOR / U+2029 PARAGRAPH SEPARATOR — line breaks that are not C0, so the text that
 *     was promised to be one line is two, wherever it is shown or logged;
 *   - U+202A-U+202E and U+2066-U+2069 — the bidi overrides. U+202E (RLO) reverses what a display shows,
 *     so a sentence can READ as the opposite of its bytes to the person it was written for.
 * Today the only sender is our own API and the words are product-copy constants, so nothing was exploited.
 * The rule is tightened anyway, because the claim this field rests on is "one plain line a display can
 * show as written", and a check that does not test that claim is not evidence for it.
 *
 * \p{Cc} is the control class by Unicode's own definition rather than a hand-typed range.
 */
const NOT_ONE_PLAIN_LINE = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u

/**
 * Pull the upstream error CODE out of a body, and only if it is one we agreed to forward.
 *
 * Same discipline as {@link extractRequestId}: one field by name, everything else dropped unread,
 * and a value that is not a plain string in the closed list yields undefined.
 */
export function extractForwardedCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const code = (body as Record<string, unknown>).code
  if (typeof code !== 'string') return undefined
  return Object.prototype.hasOwnProperty.call(FORWARDED_CODES, code) ? code : undefined
}

/**
 * Pull the PERSON'S sentence out of a body — one field by name, for a code that declares it has one.
 *
 * The same discipline as {@link extractForwardedCode}, one notch tighter because this one IS prose:
 * a plain string, trimmed non-empty, no control characters (so it cannot end a log line or smuggle a
 * second line into a display), and bounded in length (so a body cannot hand an agent a novel). A
 * value that fails any of these is dropped — the refusal still arrives, in our own words, with the
 * person's sentence absent rather than wrong.
 */
export function extractPersonMessage(body: unknown, code: string): string | undefined {
  if (!CODES_WITH_A_PERSON_MESSAGE.has(code)) return undefined
  if (typeof body !== 'object' || body === null) return undefined
  const raw = (body as Record<string, unknown>).person_message
  if (typeof raw !== 'string') return undefined
  const v = raw.trim()
  if (v === '' || v.length > PERSON_MESSAGE_MAX) return undefined
  if (NOT_ONE_PLAIN_LINE.test(v)) return undefined
  return v
}

/**
 * The advice of a forwarded code where it depends on the key the process holds. The entry in
 * FORWARDED_CODES is the sandbox advice; a key of any other kind gets the one here. A table, not a
 * branch inside forwardedRefusal, so that a second code with key-dependent advice is one more row.
 */
const KEY_DEPENDENT_FIX: Record<string, { other_than_sandbox: string }> = {
  // With a live key there is no tool that creates an agent: a person creates it in the console.
  agent_not_found: { other_than_sandbox: 'Ask for it; do not invent one.' },
}

export function forwardedRefusal(
  code: string,
  requestId?: string,
  personMessage?: string,
  keyKind: KeyKind = 'none',
): ShataleApiError | undefined {
  const known = FORWARDED_CODES[code]
  if (!known) return undefined
  const byKey = KEY_DEPENDENT_FIX[code]
  const fix = byKey && keyKind !== 'sandbox' ? byKey.other_than_sandbox : known.suggested_fix
  const e: StructuredError = { code, message: known.message, suggested_fix: fix }
  if (requestId) e.request_id = requestId
  // Only for a code that declares it: a sentence arriving under a code that has none is upstream
  // prose nobody agreed to carry, and it is dropped unread rather than passed on.
  if (personMessage && CODES_WITH_A_PERSON_MESSAGE.has(code)) e.person_message = personMessage
  return new ShataleApiError(e)
}

/**
 * SHAT-6291: THE THREE WAYS `GET /v1/purchases/{id}/shipping-address` ANSWERS 404, KEPT APART.
 *
 * One status, three different states of the world, and the agent must act differently on each:
 * the person has no address yet (send them to add one), the purchase has not reached the stage that
 * releases the address (wait, then ask again), or there is nothing to release for this purchase
 * (do not retry). The generic 404 envelope blames the id in the path or the deployment, which is
 * wrong for all three.
 *
 * ⚠️ THIS IS A ROUTE-LOCAL TABLE ON PURPOSE, NOT AN ENTRY IN FORWARDED_CODES. That dictionary is
 * one half of a pair of byte-identical files in two repositories (SHAT-3371); these codes are
 * meaningful on this one route only, and widening the global list would forward them from every
 * route. Same discipline as {@link extractForwardedCode}: one field by name, matched against a closed
 * list, everything else in the body dropped unread. A 404 whose body carries none of them is the
 * third answer ("not available"), which is also what an unreadable body means.
 */
export const SHIPPING_ADDRESS_404: Record<string, { message: string; suggested_fix: string }> = {
  shipping_address_missing: {
    message: 'The person has no shipping address on file for this purchase.',
    suggested_fix:
      'Nothing is wrong with the request. Tell the person to add a shipping address in their Shatale ' +
      'profile, then call this tool again. Do not guess or invent an address.',
  },
  shipping_address_not_ready: {
    message: 'The shipping address is not released for this purchase right now.',
    suggested_fix:
      'The address is released only while the purchase is payment_ready and the person\'s account is ' +
      'active; it is not released before that, nor after the purchase has completed. Check ' +
      'get_purchase_status (and await_purchase_approval if the person has not approved yet), then ' +
      'call this tool again. Do not try to obtain the address another way.',
  },
}

export const SHIPPING_NOT_REQUIRED = {
  message: 'This purchase was created without requires_shipping, so it has no shipping address to read.',
  suggested_fix:
    'Nothing is wrong with the request. If the goods are physical, the purchase has to be requested ' +
    'again with requires_shipping: true; otherwise there is no delivery address to fill in. Do not ' +
    'invent one.',
} as const

/** A 404 whose `code` is none of the four the API sends here. Its own result, never folded into one of them. */
export const SHIPPING_ADDRESS_UNRECOGNISED = {
  code: 'shipping_address_unrecognised_refusal',
  message: 'The API refused the shipping-address read in a way this tool does not recognise.',
  suggested_fix:
    'None of the known reasons applies, so no advice about the cause is given. Do not retry unchanged ' +
    'and do not invent an address. This is a mismatch between this MCP server and the Shatale API: ' +
    'upgrade shatale-mcp-server, or report it with this message.',
} as const

/**
 * SHAT-9109: THE TWO WAYS `GET /v1/purchases/{id}/checkout-identity` ANSWERS 404, KEPT APART.
 *
 * The buyer's email this route returns is a Shatale address made for the purchase's shop, never the
 * person's own. When the person has blocked that shop in Shatale, the API answers 404
 * `shop_blocked_by_person` and gives no identity at all. This server does not pass upstream prose
 * on, so the agent reads only what is written here: without this entry it would be told to check the
 * id in the path, and could go on to type some other email into the shop's form.
 *
 * Route-local for the reason {@link SHIPPING_ADDRESS_404} is: the code means something on this route
 * only, and adding it to FORWARDED_CODES would forward it from every route. One field by name, matched
 * against this closed list; the rest of the body is dropped unread.
 */
export const CHECKOUT_IDENTITY_404: Record<string, { message: string; suggested_fix: string }> = {
  shop_blocked_by_person: {
    message: 'The person has blocked this shop in Shatale.',
    suggested_fix:
      'The person has blocked this shop in Shatale, so there is no email to give it. ' +
      "Stop here and tell the person. Don't use another email.",
  },
}

/**
 * Every other 404 on the checkout-identity route keeps the ordinary caller-id answer, with one sentence
 * added: an identity that could not be read is no reason to put a different email into the shop's form.
 */
export const CHECKOUT_IDENTITY_NOT_FOUND_FIX_SUFFIX = " Don't use another email."

/** The `code` of a 404 on the checkout-identity route, if it is one of {@link CHECKOUT_IDENTITY_404}. */
export function extractCheckoutIdentityCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const code = (body as Record<string, unknown>).code
  if (typeof code !== 'string') return undefined
  return Object.prototype.hasOwnProperty.call(CHECKOUT_IDENTITY_404, code) ? code : undefined
}

/**
 * The `code` of a 404 on the shipping-address route, if it is one of the four the API sends there:
 * the generic `not_found` (an id that is not yours, does not exist, or is in the other environment) and
 * the three in {@link SHIPPING_ADDRESS_404} plus `shipping_not_required`. Branching is strictly on this
 * field; the rest of the body is dropped unread.
 */
export function extractShippingAddressCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const code = (body as Record<string, unknown>).code
  if (typeof code !== 'string') return undefined
  if (code === 'not_found' || code === 'shipping_not_required') return code
  return Object.prototype.hasOwnProperty.call(SHIPPING_ADDRESS_404, code) ? code : undefined
}

/**
 * The `next_action` of an `open_url` kind, when the 404 carries one (shipping_address_missing
 * sometimes does). Only type and url are read, both must be plain strings; nothing else passes.
 */
export function extractOpenUrlAction(body: unknown): { type: 'open_url'; url: string } | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const na = (body as Record<string, unknown>).next_action
  if (typeof na !== 'object' || na === null) return undefined
  const { type, url } = na as Record<string, unknown>
  if (type !== 'open_url' || typeof url !== 'string' || url.length === 0 || url.length > 2048) return undefined
  return { type: 'open_url', url }
}

export function extractRequestId(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const id = (body as Record<string, unknown>).request_id
  if (typeof id !== 'string') return undefined
  const trimmed = id.trim()
  if (!trimmed || trimmed.length > 128) return undefined
  return trimmed
}

/**
 * What the code that BUILT a request path knows about that path, carried alongside the request so a
 * failure does not have to be reconstructed from the string afterwards.
 *
 * Stated at the call site, never inferred. `unknown` is the default on purpose: a call that says
 * nothing gets an answer admitting both possibilities, rather than a confident half.
 */
export type RequestAddressing =
  /** The path carries an id the CALLER supplied; this client only interpolated it. */
  | 'caller-id'
  /** Every character of the address was composed here; the caller contributed no part of it. */
  | 'fixed'
  /** Nobody said. Answer with both possibilities. */
  | 'unknown'

/**
 * The three answers to "the server said 404", one per thing we actually know about the address.
 *
 * A table rather than a ternary, so a fourth kind of knowledge cannot compile until it has a
 * sentence of its own, and so each sentence sits next to the ones it must not contradict.
 */
const NOT_FOUND_FIX: Record<RequestAddressing, string> = {
  'caller-id':
    'Verify the id in the path — pass the id returned by the create call (purchase_id, session_id, etc.). ' +
    'One 404 covers an id that never existed, one belonging to another publisher, and one from the other ' +
    'environment (a sandbox id is not visible to a live key, or the reverse). If the id is right, the route ' +
    'may not be deployed on the environment SHATALE_API_URL points at.',
  fixed:
    'This route is not available on the connected deployment — nothing in your request is wrong. Check SHATALE_API_URL points at the right environment, and that the feature is released there.',
  unknown:
    'This could be either, and nothing here can tell which: an id in the request that does not resolve, or a ' +
    'route that is not deployed on the connected deployment. If the request carried an id, verify that first; ' +
    'otherwise check SHATALE_API_URL points at the right environment.',
}

/**
 * What the caller is RUNNING WITH. It exists because the auth advice used to be written for one of
 * the three: every 401 and every 403 told the reader to "set SHATALE_API_KEY to a valid sandbox
 * key". Under a live key that instruction is destructive — the server refuses to start with
 * SHATALE_MODE=live and a non-live key (src/index.ts), so following it stops the integration, and
 * dropping the mode flag instead silently demotes production to demo.
 */
export type KeyKind = 'none' | 'sandbox' | 'live'

const GET_A_KEY = 'Get a free one at https://admin.shatale.com/register?ref=mcp'

/**
 * Map an HTTP status into a structured, leak-safe error.
 *
 * `addressing` is what the CALL SITE knows about the path (see {@link RequestAddressing}). Omitting
 * it is not an error — it means the 404 answer names both causes instead of one.
 *
 * `keyKind` is what the process holds (see {@link KeyKind}), and it decides whether the auth advice
 * is safe to follow.
 */
export function mapHttpError(
  status: number,
  method: string,
  path: string,
  requestId?: string,
  // ⚠️ ONE NAMED BAG, NOT TWO POSITIONAL SLOTS, AND THE REASON IS FRESH. These two arrived in
  // separate branches and met in a merge: the fifth argument meant `keyKind` in one and
  // `addressing` in the other, both are string unions, and the tests kept compiling while passing
  // 'live' where the environment expected 'caller-id'. Two adjacent parameters that describe
  // different knowledge, in the same shape, is an invitation to swap them silently.
  known: { addressing?: RequestAddressing; keyKind?: KeyKind } = {},
): ShataleApiError {
  const addressing: RequestAddressing = known.addressing ?? 'unknown'
  const keyKind: KeyKind = known.keyKind ?? 'none'
  const withId = (e: StructuredError) => new ShataleApiError(requestId ? { ...e, request_id: requestId } : e)
  // 401 and 403 are different answers and were sharing one. 401: the key was not accepted. 403: it
  // WAS accepted, and this principal may not have this resource — a scope, or someone else's
  // record. Telling a 403 to replace its key sends the reader to fix the one thing that worked.
  if (status === 403) {
    return withId({
      code: 'forbidden',
      message: 'The key was accepted, but it is not allowed to do this.',
      suggested_fix:
        'This is not a bad key — do not replace it. Check that the ids in the request belong to the ' +
        'publisher this key belongs to, and that the key carries the scope this route needs.',
    })
  }
  if (status === 401) {
    return withId({
      code: 'auth_failed',
      message: 'Authentication failed.',
      suggested_fix:
        keyKind === 'live'
          ? 'The live key was not accepted. Check it is current and that SHATALE_API_URL points at ' +
            'production. Do NOT swap in a sandbox key while SHATALE_MODE=live — the server refuses ' +
            'to start on that combination, and dropping the mode flag would quietly move you off ' +
            'production.'
          : keyKind === 'sandbox'
            ? 'The sandbox key was not accepted. Check it is current and that SHATALE_API_URL points ' +
              'at the environment that issued it.'
            : `Set SHATALE_API_KEY to a valid sandbox key (sk_sandbox_*). ${GET_A_KEY}`,
    })
  }
  if (status === 404) {
    // /!\ WHO IS BLAMED FOR A 404 IS DECIDED AT THE CALL SITE, NOT BY THE SHAPE OF THE PATH — AND
    // THIS HAS NOW BEEN WRONG IN BOTH DIRECTIONS (SHAT-2678).
    //
    // First it sent EVERY 404 hunting for a bad id, which is nonsense for a genuine create: POST
    // /v1/purchases carries no id to verify. The correction guessed "creating" from the string —
    // POST, plus a last segment with no "id" in it — which reads the wrong end of the path. POST
    // /v1/sandbox/purchases/{purchaseId}/approve and POST /v1/sandbox/users/{userId}/onboarding
    // both carry a caller-supplied id in the MIDDLE and both end in a verb, so both classified as
    // creates and both were answered "nothing in your request is wrong". A 404 on either
    // overwhelmingly means the id is wrong: apps/api api/v1/sandbox.go answers absent, another
    // publisher's, and wrong-environment with one indistinguishable 404. An agent told its request
    // is blameless stops examining the one thing it can fix and reports a misconfiguration instead.
    //
    // The same guess was wrong in the other direction for every id-less GET: GET /v1/mcc-codes and
    // GET /v1/merchants/catalog were both told to "verify the id" when neither has one.
    //
    // No path string can settle this, because the answer is not in the string: `/v1/purchases` and
    // `/v1/sandbox/purchases/{id}/approve` are both "POST ending in a word". What knows is the code
    // that BUILT the path — it either interpolated a caller's id or it did not. So the fact rides
    // along with the request (`addressing`), instead of being reconstructed from its remains, and
    // where nobody stated it we name both causes rather than pick a side.
    return withId({
      code: 'not_found',
      message: `Resource not found (${method} ${path}).`,
      suggested_fix: NOT_FOUND_FIX[addressing],
    })
  }
  if (status === 429) {
    return withId({
      code: 'rate_limited',
      message: 'Rate limit exceeded.',
      suggested_fix: 'Wait a few seconds before retrying. Avoid tight polling loops on get_*_status.',
    })
  }
  if (status >= 500) {
    return withId({
      code: 'upstream_error',
      message: `Shatale API server error (HTTP ${status}).`,
      suggested_fix: 'This is a transient server-side issue. Retry shortly; if it persists, contact support@shatale.com.',
    })
  }
  return withId({
    code: 'api_error',
    message: `API request failed (HTTP ${status}).`,
    suggested_fix: 'Check your API key and request parameters, then retry.',
  })
}

/**
 * A refusal the CLIENT itself decided, where the cause is known and the advice is earned.
 *
 * Kept separate from {@link errorResult} on purpose. Both used to be the same call, and the shared
 * shape is what hid the defect below: one path knows why it failed, the other does not, and only
 * one of them may name a cause.
 */
export function refusal(structured: StructuredError): ToolCallResult {
  return jsonResult({ error: structured }, true)
}

/**
 * The ONE text for "the call failed and nothing is known about why".
 *
 * Exported so a test can assert that every tool produces exactly this, rather than each tool being
 * trusted to write a neutral sentence of its own. Fourteen private sentences is how the class came
 * about; one shared sentence is what keeps it gone.
 */
export const UNKNOWN_CAUSE = {
  message: 'The request did not complete, and no reply came back to say why.',
  suggested_fix:
    'No reply arrived, so nothing in the request has been judged. Retry, and if it keeps failing, ' +
    'look at whether the API endpoint (SHATALE_API_URL) can be reached from here — the deployment, ' +
    'not the call.',
} as const

/**
 * ⚠️ THE ONE TEXT FOR "THE LOOKUP FAILED AND WE SERVED THE BUILT-IN LIST INSTEAD" — AND IT LIVES
 * HERE, IN THE ERROR-TEXT MODULE, BECAUSE THE LEAK IT CLOSES CAME IN THROUGH A *SUCCESS*.
 *
 * Everything else in this file guards the error branch: `errorResult` echoes nothing by
 * construction, and the tools were swept once already to make sure they all go through it. The MCC
 * fallback walked straight past that guard by not being an error. `listMCCCodes` catches its own
 * failure, serves the built-in ISO 18245 list, and — measured against the published 1.0.2 — pasted
 * the caught exception's own message into the `_note` of a result with `isError` unset:
 *
 *   "_note": "... the lookup failed (Request cannot be constructed from a URL that includes
 *             credentials: http://user:<password>@127.0.0.1:9/v1/mcc-codes). ..."
 *
 * A URL in SHATALE_API_URL with a password in it therefore reached the agent's context, the
 * transcript, and anything that logs tool results — flagged as success, so nothing downstream had
 * any reason to treat it as sensitive. The API key itself is a header, not part of the URL, so it
 * was not in that string; but "which secrets does an exception happen to carry today" is not a
 * safety property, and it is not one this package controls. The exception's text is not ours: it
 * comes from fetch, from the DNS resolver, from whatever throws next release.
 *
 * ⚠️ AND THE NOTE ITSELF IS NOT THE PROBLEM — DELETING IT WOULD BE A SECOND DEFECT. The fallback
 * used to be SILENT, which made a built-in answer read as if the server had said it. What the agent
 * needs is the FACT (the lookup failed, this is the packaged list, it can be stale), and the fact
 * fits in a fixed sentence. What it has no use for is the exception's prose.
 *
 * Exported so the test pins THIS text rather than restating a paraphrase of it, the way
 * {@link UNKNOWN_CAUSE} is.
 *
 * ⚠️ AND THE LAST CLAUSE USED TO SEND THE OPERATOR SOMEWHERE THE DETAIL HAS NEVER BEEN. It read
 * "the server-side log has the detail". For the usual reasons this branch fires — DNS failure,
 * connection refused, timeout — NO SERVER WAS EVER REACHED, so no server logged anything. The only
 * copy of that detail existed in this process, and the fix above (dropping `err` from the catch)
 * destroyed it. An operator following the old sentence searches backend logs for an event that was
 * never emitted, finds nothing, and concludes the deployment is healthy.
 *
 * So the detail is now WRITTEN, to stderr, and the sentence names that place instead. stderr is
 * this package's established operator channel — src/index.ts refuses to start and explains why on
 * it — and under stdio MCP the protocol owns stdout while stderr goes to the host's own log,
 * never into the model's context. That is the whole point: the operator gets the exception, the
 * agent still does not.
 */
export const BUILT_IN_MCC_NOTE =
  'Served from this package\'s built-in ISO 18245 list, not from the API — the lookup failed. ' +
  'Codes are stable, but a code added server-side will not appear here, and the reason for the ' +
  'failure is not reported to the agent. If this matters, check that SHATALE_API_URL is reachable ' +
  'and that /v1/mcc-codes is deployed there; this server writes the reason to its own stderr.'

/**
 * The refusal for a `query` this process cannot put on a URL at all.
 *
 * ⚠️ NAMED, RATHER THAN SWEPT INTO {@link UNKNOWN_CAUSE}, BECAUSE THE CAUSE REALLY IS KNOWN HERE.
 * `encodeURIComponent` throws `URIError` on an unpaired surrogate, and it is OUR call that throws,
 * before any request is attempted — so nothing about the deployment is implicated. Answering this
 * with the unknown-cause text would send an agent to check whether the API is reachable when the
 * only thing wrong is the string it passed, which is the same misdiagnosis SHAT-2678 removed from
 * the other direction.
 */
export const MALFORMED_QUERY = {
  code: 'invalid_query',
  message: 'The search query is not valid text and cannot be placed in a URL.',
  suggested_fix:
    'Pass a plain text query (e.g. "gambling", "airline"). The string contained an unpaired ' +
    'surrogate — usually a truncated emoji or a sliced multi-byte character. Omit `query` to get ' +
    'the full list.',
} as const

/** The same, for the one non-answer we CAN name: our own timeout fired. */
export const TIMED_OUT = {
  // Not "the request was sent": one AbortController is armed before fetch, so it also covers DNS and
  // connect. An abort from a host that never accepted a connection means nothing was sent at all.
  message: 'No reply arrived before the timeout.',
  suggested_fix: UNKNOWN_CAUSE.suggested_fix,
} as const

/**
 * The advice for "no reply came back" on a call that CARRIED an idempotency key (request_purchase, SHAT-9503).
 *
 * ⚠️ {@link UNKNOWN_CAUSE}'s advice is false here. "Nothing in the request has been judged" holds only if the request
 * never reached the server, and a timeout or a lost connection cannot tell us that: the purchase may already exist.
 * An agent that believes the old sentence retries without the key, or tells the person nothing was bought, and both
 * can cost a second purchase. What ends that safely is the key we sent, which this error also carries: a repeat with
 * it gets the same purchase back, not a new one.
 *
 * Where no reply came back, and where the reply says nothing about the purchase: a 5xx (`upstream_error`) — a 502 or
 * 504 from a proxy in front of the API is a lost reply under another name — and a 2xx whose body could not be read.
 * Where the server DID answer with a reason (any other ShataleApiError), its own advice stands.
 */
export const NO_REPLY_WITH_KEY_FIX =
  'No reply arrived that says what happened — the connection failed, the call timed out, the server failed (HTTP ' +
  '5xx) or its answer could not be read — so it is not known whether the purchase was made: the request may have ' +
  'reached the server. Retry with the idempotency_key from this error — you will get the same purchase ' +
  'back, not a second one. Do not retry without it, and do not tell the person nothing was bought. If it keeps ' +
  'failing, look at whether the API endpoint (SHATALE_API_URL) can be reached from here — the deployment, not ' +
  'the call.'

/**
 * Convert a CAUGHT error into a structured, leak-safe tool error result.
 *
 * ⚠️ THE SECOND ARGUMENT IS A CODE, NOT A DIAGNOSIS, AND THAT IS THE WHOLE POINT. SHAT-2678.
 *
 * This used to take a whole `fallback: StructuredError`, and every tool wrote one as a sentence
 * about WHY the call failed: "Confirm the merchant, amount, and user details are valid, then
 * retry." But this branch is reached precisely when the error is NOT a ShataleApiError — when the
 * server never answered at all. Measured against the published package with an unreachable API: a
 * connection refused came back advising the caller to check the merchant and the amount. An agent
 * follows that: it edits a perfectly good request and retries into a void, and the one fact that
 * would end the loop — nobody is listening — is the fact the message replaced.
 *
 * A fallback is stated exactly where the cause is unknown, so it must not name a cause. Input
 * advice belongs to the branch where the SERVER rejected the input, which is `mapHttpError` — a
 * distinction this file already drew once, for the 404 that kept meaning "not deployed".
 *
 * Nothing from the caught error is echoed: a raw message can carry a URL, a path or a driver
 * string, and the agent has no use for it.
 */
export function errorResult(err: unknown, code: string, sent?: { idempotency_key: string }): ToolCallResult {
  const timedOut = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
  const error: StructuredError =
    err instanceof ShataleApiError ? err.toStructured() : { code, ...(timedOut ? TIMED_OUT : UNKNOWN_CAUSE) }
  // SHAT-9503: the key we sent, whatever the error — see StructuredError.idempotency_key for why it may be shown.
  if (sent) {
    error.idempotency_key = sent.idempotency_key
    // No reply that says what happened, on a keyed call: the outcome is unknown, and the key is what makes a repeat
    // safe — see NO_REPLY_WITH_KEY_FIX. A 5xx counts: it says nothing about the purchase.
    if (!(err instanceof ShataleApiError) || err.code === 'upstream_error') error.suggested_fix = NO_REPLY_WITH_KEY_FIX
  }
  return jsonResult({ error }, true)
}
