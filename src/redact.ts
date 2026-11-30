/**
 * Defense-in-depth PCI guard: no card-ish shape reaches the LLM reasoning context, the MCP host's
 * logs or the chat history from a path we have not deliberately allowed.
 *
 * 🔴 THE PARAGRAPH THAT STOOD HERE DESCRIBED A RESPONSE THAT NO LONGER EXISTS, AND NAMED A FILE TO
 * PROVE IT (SHAT-3346). It read: "The backend's purchase response embeds the raw PAN + CVV of the purchase's card
 * under `payment.card` when a card is issued (apps/api purchases.go purchaseToJSON)."
 *
 * Measured on apps/api origin/main, 2026-09-15 — purchases.go builds that block as
 *
 *     cardBlock := map[string]any{"last4": last4(resp.Card.PAN)}
 *     if resp.Card.CardID != "" { cardBlock["card_ref"] = resp.Card.CardID }
 *
 * and nothing else. The raw PAN/CVV/expiry were taken off this response by SHAT B-1 and live only on
 * GET /v1/purchases/{id}/card-credentials. `merchant_locked` was removed by SHAT-2710.
 *
 * ⚠️ AND THE CLAIM CONTRADICTED THIS FILE'S OWN LATER SECTION. That reveal path is in
 * OUR_CARD_PATHS below — we pass it through deliberately, because the card is one WE issued and
 * withholding its digits removes the only way to use the thing we gave the agent (SHAT-2610). So the
 * opening sentence said the scrub's subject was a response that carries no PAN, while the file's
 * own allowlist said the response that does carry one is not scrubbed at all.
 *
 * ⇒ DIRECTION OF THE HARM, STATED SO IT IS NOT READ AS WORSE THAN IT IS: THERE WAS NO LEAK. The
 * scrub had nothing to cut on the purchase path and passed it through. What was wrong was KNOWLEDGE
 * — a false statement about another system's contract, written as a fact with an address, inside the
 * reasoning of the component that guards a card surface. A defence described as load-bearing and
 * inert in fact is what somebody leans on tomorrow ("the PAN gets stripped on the way anyway").
 *
 * 📌 WHAT THIS GUARD IS ACTUALLY FOR, now that the subject is named correctly: a card-ish shape on
 * ANY path that is not on the allowlist — the customer's own instrument, which is never ours to
 * show; a future response that starts carrying card data; a tool added tomorrow that nobody thought
 * about. It is cheap precisely because it is inert today.
 *
 * 📌 THE OTHER HALF OF THIS FACT IS PINNED WHERE IT IS PRODUCED. apps/api holds
 * TestThePurchaseCardBlockCarriesOnlyAReferenceAndLast4 (api/v1), which asserts that block's key set
 * by name and fails if a PAN returns to it. A fixture here is a claim about THAT system and cannot
 * check itself — which is exactly how the paragraph above stayed wrong while its test stayed green.
 *
 * /!\ THIS FILE EXISTS BECAUSE THE INVARIANT WAS A PROPERTY OF FOUR CALL SITES, NOT OF THE SYSTEM.
 *
 * The redactor's own comment claimed the global form — "this walks the whole result and enforces one
 * invariant everywhere: NO TOOL RESULT CARRIES A NUMBER+CVV PAIR" — and that was true of what the
 * FUNCTION does and false of what the SERVER does. Measured before this change: it was applied at
 * exactly four places (three in purchase.ts, one in sandbox.ts). Every other tool returned the
 * upstream body unfiltered, and a tool added tomorrow got no redaction from anywhere.
 *
 * That is the same shape three other defects this week had: an invariant written into a method,
 * with every path that does not call the method left unguarded — the delegation-status sync a raw
 * UPDATE walked around, the id validation five handlers had and eight did not, the wire fixtures
 * that covered five tools out of seventeen.
 *
 * So the scrub now runs in ShataleClient.request, on every response, before any tool sees it. It is
 * a property of the CLIENT: there is one door, a new tool cannot miss it by not knowing it exists,
 * and its absence would be visible in one place rather than by auditing every handler.
 *
 * Nothing legitimate is lost. No tool needs a PAN in its result — `card_number` is an INPUT to
 * sandbox_simulate_authorization, not an output, and the checkout tools return identities. last4 is
 * derived before the deletion so an agent can still tell two cards apart.
 */

import {
  isRevealedNumber,
  rememberRevealedPan,
  REMOVED_MARKER,
  scrubRevealedValues,
} from './revealed-pans.js'

// Strip PAN and CVV from anything a tool is about to hand back.
//
// This used to reach exactly one shape — `payment.card` — while guest.ts told readers a raw PAN is
// "NEVER returned". Review's call was to widen the redactor rather than narrow the copy, and that is
// the right side to move: the copy is the promise a reader acts on, and narrowing a PCI claim to
// match the code optimises the wrong half. A caller who believes the promise and finds a PAN has
// been misled by us; a caller who believes it and finds nothing has lost nothing.
//
// Today's backend emits only the static 4242 test card, so nothing here is a live leak — which is
// precisely why it is cheap to make the guarantee true before it needs to be.
//
// The walk is depth-limited and cycle-safe: a redactor that hangs on a self-referential response
// would take the tool down with it.
/**
 * ⚠️ WHOSE CARD IT IS, NOT WHETHER IT LOOKS LIKE A CARD — SHAT-2610.
 *
 * The scrub was SHAPE-BASED: `isCardish` fires on any object carrying number/card_number/cvv/cvc,
 * whoever the card belongs to. That made it correct about the customer's instrument and wrong about
 * ours — and the two are different subjects with opposite requirements.
 *
 * THE CARD WE ISSUE IS A TOOL WE HANDED THE AGENT SO IT COULD PAY. We minted it, we hold it, it is
 * capped, and withholding its digits from the agent removes the only way to use the thing we gave it
 * for exactly that. A protection that takes away the working path is the "half is worse than none"
 * shape this codebase keeps finding, pointed inward.
 *
 * THE CUSTOMER'S CARD IS NOT OURS TO SHOW, EVER, IN ANY MODE. That is untouched.
 *
 * ⚠️ AND THE DISCRIMINATOR IS PROVENANCE, NOT A FIELD IN THE BODY. A field in a response body can be
 * removed or renamed by the API (`merchant_locked` was, SHAT-2710), so it cannot be what decides
 * whether to reveal a PAN. What we know for certain is which endpoint we called, so revealing is an
 * ALLOWLIST of paths that return a card WE issued. Anything else keeps the scrub, including any
 * shape we have not seen yet.
 */
// Exported so a TEST can derive from it rather than restate it. The shipped copy in guest.ts
// describes this list in words; if the list and the words are maintained separately, one of them
// goes stale silently — which is exactly what happened when the allowlist was introduced and the
// "never returned" promise stayed (SHAT-2678 follow-up).
export const OUR_CARD_PATHS: RegExp[] = [
  // Sandbox approval hands back the purchase's card for the checkout the agent is about to fill.
  /^\/v1\/sandbox\/purchases\/[^/]+\/approve$/,
  // The dedicated no-store reveal path, for when the client learns to call it.
  /^\/v1\/purchases\/[^/]+\/card-credentials$/,
]

/** True when the response for `path` carries a card THIS platform issued. */
export function pathReturnsOurCard(path: string): boolean {
  const clean = path.split('?')[0]
  return OUR_CARD_PATHS.some((re) => re.test(clean))
}

export function redactPurchaseCard(result: unknown, path?: string): unknown {
  if (path !== undefined && pathReturnsOurCard(path)) {
    // 🔴 THE ONE PLACE A NUMBER LEGITIMATELY LEAVES — so it is the one place to remember it. The agent
    // needs this PAN; that is the product. What it must not get is the SAME number arriving later in
    // some other answer's free text, where nothing in the body says it is a card.
    rememberCardsIn(result, 0)
    return result
  }
  // Two scrubs, two questions. By KEY: is this field a card number (number, card_number, pan, cvv, cvc)?
  // By VALUE: is this text one of the numbers we handed out, in any spelling? A field called `note` or
  // `metadata.memo` answers no to the first and yes to the second — measured leaking in all ten
  // spellings by the canary in shatale-api (SHAT-8737).
  return scrub(result, 0, new WeakMap())
}

/** Walk an allowlisted response and remember every card number in it. Depth-limited like the scrub. */
function rememberCardsIn(node: unknown, depth: number): void {
  if (!node || typeof node !== 'object' || depth > SCRUB_MAX_DEPTH) return
  if (Array.isArray(node)) {
    for (const v of node) rememberCardsIn(v, depth + 1)
    return
  }
  const o = node as Record<string, unknown>
  const pan = panOf(o)
  if (pan !== undefined) rememberRevealedPan(pan)
  for (const k of Object.keys(o)) rememberCardsIn(o[k], depth + 1)
}


const CARD_NOTE =
  'Raw PAN/CVV are withheld from the agent context (PCI). Retrieve the card out-of-band ' +
  'via the checkout executor, not from this response. For the checkout form\'s identity fields, ' +
  'use get_checkout_cardholder (cardholder/billing) and get_checkout_customer (buyer).'

// A node is card-ish if it carries a PAN-shaped field. Keyed on the field, not on the
// parent's name, because the parent is what kept changing — `card`, `issued_card`,
// a bare array element — while the sensitive field itself never did.
//
// ⚠️ `pan` IS HERE BECAUSE IT IS THE API'S OWN NAME, AND IT WAS MISSING (SHAT-3023). shatale-api's
// reveal (RevealCard, apps/api/api/v1/purchases.go) answers `{pan, cvv, exp_month, exp_year, last4}`,
// and its own register of cardholder-data names (api/v1/cardholder_data_refusal.go) lists `pan` as
// "a card number". This scrub knew `number` and `card_number` only — the names the mock used. So the
// reveal shape, arriving on any path OFF the allowlist, lost its cvv and KEPT ITS PAN: measured by
// tests/unit/the-end-of-a-purchase-reads-the-apis-own-names.test.ts before this line changed. The
// cvv branch fired, the `_note` was attached saying the PAN was withheld, and the PAN sat next to it.
function panOf(o: Record<string, unknown>): string | undefined {
  if (typeof o.number === 'string') return o.number
  if (typeof o.card_number === 'string') return o.card_number
  if (typeof o.pan === 'string') return o.pan
  return undefined
}

function isCardish(o: Record<string, unknown>): boolean {
  return panOf(o) !== undefined || 'pan' in o || 'cvv' in o || 'cvc' in o
}

// ⚠️ THE LIMIT IS WHERE THE WALK STOPS READING — AND WHAT IT HAS NOT READ, IT DOES NOT PASS (SHAT-4307).
// This line used to be `if (depth > 12 || …) return node`: everything below depth 12 came back
// exactly as it arrived, so a card nested 13 levels down kept its PAN and CVV on a path off the
// allowlist (second hand on shatale-mcp-server#93 measured it at depth 14). No API response nests that
// deep today — but this scrub exists for the response nobody has seen yet, and a limit below which it
// silently stands aside is a documented way round it. So an OBJECT or ARRAY past the limit is replaced,
// whole, by TOO_DEEP_MARKER. A primitive there is left alone: it can only be a card number if its
// parent is card-ish, and its parent was read. Depth counts from the root (0), one per object/array.
export const SCRUB_MAX_DEPTH = 12
export const TOO_DEEP_MARKER =
  `[withheld by the PCI scrub: nested deeper than ${SCRUB_MAX_DEPTH} levels, so it was not read]`

// ⚠️ AND AN OBJECT MET A SECOND TIME GETS ITS SCRUBBED COPY, NOT ITSELF (SHAT-4307). The walk used
// to remember objects in a WeakSet and, on meeting one again — a cycle, or the same object under two
// keys — return THE ORIGINAL, unscrubbed: a card that pointed at itself came back with its PAN. A
// response from JSON.parse never shares a reference, so the API cannot reach this; any caller that
// hands the scrub an object graph can. The map now records the COPY before descending, so a second
// visit (and a cycle closing on an ancestor still being built) receives the scrubbed one.
function scrub(node: unknown, depth: number, done: WeakMap<object, unknown>): unknown {
  // 🔴 THE VALUE SCRUB RIDES THIS WALK, IT DOES NOT GET ITS OWN. My first version ran a second pass over
  // the result, and it broke the cycle invariant this walk keeps so carefully: the second pass built new
  // objects without a WeakMap, so `out.wrap.self` no longer pointed at the scrubbed copy. The test for
  // that (SHAT-4307's cycle case) caught it. One walk, one cycle map — and a string is scrubbed where it
  // is met, which also means every string is covered, not only the ones a second walk would reach.
  if (typeof node === 'string') return scrubRevealedValues(node)
  // 🔴 A JSON NUMBER CARRIES A CARD EXACTLY. Sixteen digits starting with 4 or 5 are below 2^53, so
  // `ref: 4242424242424242` in a body is the card with nothing lost — and the first version of this
  // walked past it, because it only looked at strings (second hand on #142, blocker 2).
  if (typeof node === 'number') return isRevealedNumber(node) ? REMOVED_MARKER : node
  if (!node || typeof node !== 'object') return node
  if (depth > SCRUB_MAX_DEPTH) return TOO_DEEP_MARKER
  if (done.has(node)) return done.get(node)

  if (Array.isArray(node)) {
    const arr: unknown[] = []
    done.set(node, arr)
    for (const v of node) arr.push(scrub(v, depth + 1, done))
    return arr
  }

  const o = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  done.set(node, out)
  for (const k of Object.keys(o)) {
    // 🔴 THE KEY IS SCRUBBED TOO. `{metadata: {"4242…": "x"}}` kept the card in the key, in all ten
    // spellings, because this line used to be `out[k] = scrub(o[k], …)` — the value went through the
    // scrub and the key was copied (second hand on #142, blocker 1; the scrubbed values beside the
    // surviving key were the control that the instrument worked).
    //
    // ⚠️ AND A COLLISION IS NOT DROPPED SILENTLY. Two keys can scrub to the same text — "4242…" and
    // "4242… " both become the marker — and `out[key] = …` would keep the last and lose the rest without
    // a word. A reader who sees one field cannot know a second was removed, so the later ones are kept
    // under the marker with a counter. The data stays; only the number is gone.
    let key = scrubRevealedValues(k)
    if (key !== k && Object.prototype.hasOwnProperty.call(out, key)) {
      let n = 2
      while (Object.prototype.hasOwnProperty.call(out, `${key} (${n})`)) n += 1
      key = `${key} (${n})`
    }
    out[key] = scrub(o[k], depth + 1, done)
  }

  if (isCardish(o)) {
    const pan = panOf(o)
    if (pan) {
      // last4 is derived before the delete — an agent still needs to tell two cards
      // apart, and taking that away would push it to ask for the PAN some other way.
      out.last4 = pan.slice(-4)
    }
    // Deleted whether or not a PAN string was found: a `pan` that is not a string (a number, an
    // object) is still a card number in the wrong type, and the wrong type is no reason to keep it.
    delete out.number
    delete out.card_number
    delete out.pan
    delete out.cvv
    delete out.cvc
    out._note = CARD_NOTE
  }
  return out
}
