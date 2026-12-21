import { createHash } from 'node:crypto'
import type { PurchaseInput, CredentialInput, SandboxAuthInput } from './types.js'
import { VERSION as CLIENT_VERSION } from './version.js'
import { mapHttpError, extractRequestId, extractForwardedCode, extractPersonMessage, forwardedRefusal, extractShippingAddressCode, extractOpenUrlAction, extractCheckoutIdentityCode, SHIPPING_ADDRESS_404, CHECKOUT_IDENTITY_404, CHECKOUT_IDENTITY_NOT_FOUND_FIX_SUFFIX, SHIPPING_NOT_REQUIRED, SHIPPING_ADDRESS_UNRECOGNISED, ShataleApiError, BUILT_IN_MCC_NOTE, type RequestAddressing, type KeyKind } from './errors.js'
import { redactPurchaseCard } from './redact.js'
import { toMinorUnits, normaliseCurrency } from './minor-unit.js'
import { forLog } from './log-value.js'
import { personQuery } from './person-scope.js'
import { challengeFromApi, type AuthChallenge } from './hosted/challenge.js'

/**
 * What the HOSTED server adds to a client it builds for one request. Absent on stdio and on the
 * single-key HTTP transport, where the client behaves exactly as before.
 */
export interface ClientOptions {
  /** The service identity and correlation headers (hosted/service-identity.ts). Never logged. */
  extraHeaders?: Readonly<Record<string, string>>
  /** Told what the API said about the person's token, for the hosted transport to relay (hosted/challenge.ts). */
  onAuthChallenge?: (challenge: AuthChallenge) => void
  /**
   * The fetch every API request goes through. The hosted server passes one that presents its client certificate
   * (hosted/client-certificate.ts); absent, the global fetch, exactly as before.
   */
  fetch?: typeof fetch
}

/**
 * Flattens an error's `cause` chain into one operator-readable line.
 *
 * ⚠️ FOR STDERR ONLY — NEVER FOR ANYTHING AN AGENT RECEIVES. Everything a tool returns goes through
 * `errorResult`, which echoes nothing by construction. This exists for the one place that must tell
 * the OPERATOR what happened (the `list_mcc_codes` fallback), on the channel the model cannot see.
 *
 * ⚠️ AND IT EXISTS BECAUSE `err.message` ALONE SAYS NOTHING. Node's fetch reports every network
 * failure as the same two words — `fetch failed` — and puts the thing that actually happened one
 * level down in `cause`: `connect ECONNREFUSED 127.0.0.1:9`, `getaddrinfo ENOTFOUND …`, a timeout.
 * Logging only the message produces a line that is identical for DNS, refusal and timeout, which
 * are precisely the three cases the note tells the operator this log will distinguish. A promise of
 * a reason has to deliver the reason.
 */
export function describeErrorChain(err: unknown, maxDepth = 5): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < maxDepth && cur && typeof cur === 'object'; depth++) {
    if (seen.has(cur)) break // a cause chain may loop back on itself
    seen.add(cur)
    const e = cur as { message?: unknown; code?: unknown; cause?: unknown }
    if (typeof e.message === 'string' && e.message) {
      // The code is the part an operator greps for, and it is not always in the message.
      const code = typeof e.code === 'string' && !e.message.includes(e.code) ? ` (${e.code})` : ''
      const line = `${e.message}${code}`
      if (!parts.includes(line)) parts.push(line)
    }
    cur = e.cause
  }
  return parts.length ? parts.join(' ← ') : String(err)
}

/**
 * SHAT-1682: derive a STABLE idempotency key from the purchase's identifying
 * fields, so an LLM (or transport) that retries the same logical `request_purchase`
 * — e.g. after the 30s fetch timeout below — reuses the same key and the backend
 * de-dups instead of charging twice. A per-call `randomUUID()` did the opposite:
 * every retry got a fresh key and became a SECOND real purchase (the money-out
 * "intent-first / stable key" lesson). Callers who genuinely want to repeat an
 * identical purchase must pass an explicit `idempotency_key` to differentiate.
 */
/**
 * A stable idempotency key for an operation identified by its target, not by its payload.
 *
 * ⚠️ DETERMINISTIC, NOT RANDOM, FOR THE SAME REASON AS deriveIdempotencyKey ABOVE. A per-call
 * `randomUUID()` gives every retry a fresh key, so a transport retry or an LLM repeating itself
 * becomes a SECOND real effect — the exact defect SHAT-1682 fixed for purchases. Keyed on the
 * operation and its target, a retry of "approve purchase X" is the same intent and de-dups, while
 * "approve purchase Y" is a different key.
 *
 * ⚠️ AND THAT IS THE RIGHT CHOICE ONLY BECAUSE THESE OPERATIONS ARE ADDRESSED, NOT CREATED. Each
 * names a row that already exists (a purchase, a user), so repeating the call can only ever mean
 * "do that same thing again". request_purchase is different — it CREATES — which is why it hashes
 * what identifies the purchase and lets a caller pass an explicit key to repeat one deliberately.
 */
export function deriveOperationKey(operation: string, ...targets: string[]): string {
  const canonical = JSON.stringify([operation, ...targets])
  return 'mcp-' + createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

/**
 * SHAT-9503. The shop a purchase is at, as the idempotency key reads it: the host of `merchant`, not its text.
 *
 * `merchant` is a name or a domain, written by an agent, and the same shop arrives as `https://shop.example/a`,
 * `shop.example/b`, `SHOP.EXAMPLE` or `www.shop.example`. Read as text, each is another key and so another purchase.
 * A URL or a bare domain gives its hostname (lower case, as URL reads it), without a leading `www.` or a trailing
 * dot. Anything that is not a host — a name such as `Nike Store` — is the trimmed text in lower case.
 */
export function merchantHost(merchant: string): string {
  const text = merchant.trim()
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  let host: string
  try {
    host = new URL(withScheme).hostname
  } catch {
    return text.toLowerCase()
  }
  if (host === '') return text.toLowerCase()
  return host.replace(/\.$/, '').replace(/^www\./, '')
}

export function deriveIdempotencyKey(input: PurchaseInput, amountCents: number): string {
  // JSON.stringify (not a space-join): fields can contain spaces, so a delimiter
  // join lets two DIFFERENT purchases canonicalize to the same string and collide
  // onto one key.
  //
  // SHAT-9503: what identifies the purchase, and nothing an agent words. The description was in the key, so an
  // agent that repeated a purchase in other words got a second key and the person paid twice; the shop is its host
  // (merchantHost), for the same reason. A caller who means a second, identical purchase passes its own key.
  const parts: unknown[] = [
    input.publisher_user_id,
    input.agent_id,
    merchantHost(input.merchant),
    amountCents,
    input.currency,
  ]
  // SHAT-6291: the same purchase with and without delivery is a different purchase, so it must not
  // share a key. Appended ONLY when true, so a call that does not ask for shipping keys as it did without the flag.
  if (input.requires_shipping === true) parts.push('requires_shipping')
  const canonical = JSON.stringify(parts)
  return 'mcp-' + createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

/**
 * Translate the LLM-facing purchase shape (`merchant` + decimal `amount`)
 * into the backend wire contract. apps/api (api/v1/purchases.go) decodes
 * `merchant_ref` (string) + `amount_cents` (int64), so convert here at the
 * HTTP boundary rather than leaking cents into the agent-facing schema.
 */
export function toPurchaseWireBody(
  input: PurchaseInput,
  generateIdempotencyKey: boolean,
): Record<string, unknown> {
  // SHAT-9284: in the currency's minor unit (JPY 5790 → 5790, BHD 1.234 → 1234, EUR 12.34 → 1234), not ×100 for
  // every currency. request_purchase refuses such an amount before it gets here; this refusal is for any other caller,
  // so that no path rounds an amount the agent did not mean. For a two-decimal currency the figure — and so the
  // derived idempotency key — is the one the ×100 rule gave.
  const minor = toMinorUnits(Number(input.amount), input.currency)
  if (!minor.ok) {
    throw new Error(`amount ${input.amount} cannot be expressed in the minor unit of ${normaliseCurrency(input.currency)}`)
  }
  const amountCents = minor.minor
  const body: Record<string, unknown> = {
    publisher_user_id: input.publisher_user_id,
    agent_id: input.agent_id,
    merchant_ref: input.merchant,
    amount_cents: amountCents,
    currency: input.currency,
    description: input.description,
  }
  if (input.user_hint) body.user_hint = input.user_hint
  // SHAT-6291: a flag only. The API refuses address keys on this route (400), so none is ever built
  // here. Omitted when the caller did not say, so a 1.4.0-shaped call is byte-identical on the wire.
  if (input.requires_shipping !== undefined) body.requires_shipping = input.requires_shipping
  // Explicit caller key wins; otherwise a DETERMINISTIC key (not random) so
  // retries of the same logical purchase de-dup rather than double-charge.
  if (input.idempotency_key) body.idempotency_key = input.idempotency_key
  else if (generateIdempotencyKey) body.idempotency_key = deriveIdempotencyKey(input, amountCents)
  return body
}

/** How long ONE request to the API may take, headers and body, unless the client is built with another bound. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

export class ShataleClient {
  /**
   * @param timeoutMs how long ONE request may take, headers AND body. Defaults to the 30s the
   * server has always used; injectable so a test can prove the bound holds without waiting 30
   * seconds, which is the only reason the previous version of this bound went unverified for so
   * long. See `request` for what the bound did and did not cover before.
   */
  constructor(
    private readonly baseURL: string,
    private readonly apiKey: string,
    private readonly timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    private readonly options: ClientOptions = {},
  ) {}

  /**
   * The bound on ONE request, as this client enforces it. await_purchase_approval plans its wait with it (SHAT-9094):
   * a call is begun only if, run to this bound, it still ends inside the time the tool has.
   */
  get requestTimeoutMs(): number {
    return this.timeoutMs
  }

  /**
   * What this process is RUNNING WITH — read from the key it holds, never from a flag someone set.
   * The auth advice depends on it: telling a live integration to swap in a sandbox key is
   * destructive (SHAT-2678 follow-up), and telling a keyless session to check its scopes is noise.
   */
  private keyKind(): KeyKind {
    if (!this.apiKey) return 'none'
    if (this.apiKey.startsWith('sk_live_')) return 'live'
    if (this.apiKey.startsWith('sk_sandbox_')) return 'sandbox'
    return 'none'
  }

  /**
   * SHAT-1686. Derived credential idempotency keys, anchored to the FIRST request of a window
   * rather than to a clock grid. See requestCredentials for why the grid had to go.
   *
   * Bounded: entries are pruned when they expire, and the map is capped, so a long-lived server
   * asked for credentials by many agents cannot grow this without limit.
   */
  private readonly credentialKeys = new Map<string, { key: string; expiresAt: number }>()

  /**
   * How long a derived key is reused. One hour, and since SHAT-3428 that is a LOCAL choice rather
   * than a mirror of anything.
   *
   * 🔴 IT USED TO SAY IT MIRRORED `credentials/service.go: defaultTTL = 1 hour`, AND THAT CONSTANT
   * NO LONGER EXISTS. The owner cancelled the term: a credential lives until it is revoked, the
   * column that held an expiry is NULL for every row minted since (migration 283), and the API no
   * longer accepts `ttl_seconds` at all. So the stated reason — "reusing a key past the
   * credential's life would replay something already expired" — describes a life that no longer
   * ends, and the note named the very thing it warned about: a ONE-DIRECTIONAL coupling to another
   * repository's constant, which nothing here would notice being deleted. It was deleted.
   *
   * ⚠️ THE WINDOW STAYS AT ONE HOUR ANYWAY, AND FOR A REASON OF ITS OWN: it bounds how long this
   * process holds a derived key in memory, which is a property of THIS client and not of the
   * credential. Lengthening it because the credential now lives longer would be following the old
   * comment's logic after its premise died.
   */
  private static readonly DERIVED_KEY_WINDOW_MS = 60 * 60 * 1000

  private static readonly MAX_CREDENTIAL_KEYS = 512

  /**
   * ⚠️ `addressing` IS THE ONE FACT ONLY THIS FILE HAS, AND IT MUST BE STATED, NOT GUESSED
   * (SHAT-2678).
   *
   * Every method below either interpolates an id the caller handed us or composes a constant
   * path. That is knowledge, and it decides who a 404 blames — see `NOT_FOUND_FIX` in errors.ts
   * for what was wrong twice when the answer was inferred from the path string instead.
   *
   * The default is 'unknown' deliberately. A new route whose author forgets this argument gets an
   * answer that admits both causes; it does NOT inherit a confident wrong half. Say 'fixed' only
   * where the caller contributed no part of the address.
   */
  async request(
    method: string,
    path: string,
    body?: unknown,
    addressing: RequestAddressing = 'unknown',
    // A route whose 404 has more than one meaning, read from the body's `code` against a closed list
    // in errors.ts. SHAT-6291: the shipping-address read. SHAT-9109: the checkout-identity read. One
    // named value rather than a boolean per route, so two adjacent flags cannot be swapped.
    route404?: 'shipping-address' | 'checkout-identity',
  ): Promise<unknown> {
    const shippingAddress404 = route404 === 'shipping-address'
    const checkoutIdentity404 = route404 === 'checkout-identity'
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }

    // SHAT-1465: attribution headers identify the official MCP client so the
    // backend can derive guest→sandbox→purchase funnel events from already-
    // authenticated traffic. Gated on apiKey presence ON PURPOSE — guest mode
    // sends no attribution headers and stays intentionally untracked (no new
    // transport, no telemetry endpoint; see README "Privacy & telemetry").
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`
      headers['User-Agent'] = `shatale-mcp-server/${CLIENT_VERSION}`
      headers['X-Shatale-Client'] = 'shatale-mcp-server'
      headers['X-Shatale-Client-Version'] = CLIENT_VERSION
    }
    // The hosted server's service identity and correlation, added AFTER the attribution so no
    // header above can be overridden by them, and never by a tool.
    if (this.options.extraHeaders) Object.assign(headers, this.options.extraHeaders)

    // /!\ THE TIMEOUT USED TO COVER ONLY THE HEADERS, AND THE MISSING `await` IS THE WHOLE BUG.
    //
    // This was `return res.json()` inside the try. `finally` runs when the try block RETURNS, not
    // when the returned promise settles — so `clearTimeout` fired the instant fetch resolved its
    // headers, cancelling the abort before a single byte of body had been read. An upstream that
    // answered `200` and then stalled mid-body was never aborted by anything.
    //
    // Measured before the fix, against a local server: stalling BEFORE headers aborted at 30.3s as
    // intended; sending `200` plus a partial body and never ending left the call still hanging at
    // 45 seconds with no result. A stdio MCP server is one process serving one agent — a request
    // that never settles is an agent that never answers again, with nothing logged anywhere.
    //
    // `return await` keeps the try frame alive until the body is parsed, so the timer really does
    // bound the whole exchange. It is the one place in this file where `return await` is load-
    // bearing rather than noise, which is exactly why a linter or a tidy-up would remove it.
    //
    // SECURITY.md has claimed "each API call is bounded by a 30s timeout" throughout; it is true
    // from here on.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const res = await (this.options.fetch ?? fetch)(`${this.baseURL}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      if (!res.ok) {
        // What the API said about the person's TOKEN is the hosted server's to relay as the HTTP
        // status of the MCP request (hosted/challenge.ts). Reported before the error below is built; the tool
        // still gets its ordinary refusal, which the hosted transport then replaces.
        if (this.options.onAuthChallenge) {
          const challenge = challengeFromApi(res.status, res.headers.get('www-authenticate'))
          if (challenge) this.options.onAuthChallenge(challenge)
        }
        // F-006 / SHAT-1463: never leak raw backend bodies — map the status to a
        // structured {code, message, suggested_fix} error instead.
        //
        // /!\ ONE FIELD IS READ OUT OF THAT BODY, BY NAME, AND NOTHING ELSE: request_id.
        //
        // This used to discard the body unread, and the comment above described that as the leak
        // guard. It is not — the guard is that no upstream MESSAGE reaches the agent, and that holds
        // exactly as before. What was lost with the body was the one field the backend puts there to
        // make a failure traceable: writeErrorCtx sends `request_id` on every error, and on a
        // REDACTED 5xx it mints a correlation id specifically so the client can be told nothing while
        // the real detail stays findable in the server log. Throwing that away meant a person
        // debugging a 500 had a fixed sentence and no way to find the record behind it.
        //
        // extractRequestId reads that one key and drops the rest of the body unread, refusing
        // anything that is not a short plain string — so a hostile or malformed body cannot use this
        // field as a channel. A pointer to a record is not the record.
        //
        // The read cannot itself become a failure: a body that is empty, truncated or not JSON makes
        // this undefined, and the error is thrown exactly as it was before.
        //
        // SHAT-3362: И ВТОРОЕ ПОЛЕ ПО ИМЕНИ — `code`, но только из ЗАКРЫТОГО списка. Тело читается
        // ОДИН раз: повторный res.json() бросил бы на уже вычитанном потоке, и отказ превратился
        // бы в исключение о клиенте вместо отказа сервера.
        let requestId: string | undefined
        let forwarded: string | undefined
        let personMessage: string | undefined
        let shippingCode: string | undefined
        let shippingAction: { type: 'open_url'; url: string } | undefined
        let identityCode: string | undefined
        try {
          const body = await res.json()
          requestId = extractRequestId(body)
          forwarded = extractForwardedCode(body)
          // SHAT-8390: read in the SAME single pass over the body — a second res.json() would throw on
          // an already-consumed stream and turn the server's refusal into an exception about us.
          if (forwarded) personMessage = extractPersonMessage(body, forwarded)
          if (shippingAddress404 && res.status === 404) {
            shippingCode = extractShippingAddressCode(body)
            shippingAction = extractOpenUrlAction(body)
          }
          if (checkoutIdentity404 && res.status === 404) identityCode = extractCheckoutIdentityCode(body)
        } catch {
          requestId = undefined
          forwarded = undefined
          personMessage = undefined
          shippingCode = undefined
          shippingAction = undefined
          identityCode = undefined
        }
        // SHAT-6291: EVERY 404 on the shipping-address route carries a `code`; branch on it alone.
        // `not_found` is the generic refusal and falls through to the ordinary 404 mapping below.
        if (shippingAddress404 && res.status === 404 && shippingCode !== 'not_found') {
          const known =
            shippingCode === 'shipping_not_required'
              ? SHIPPING_NOT_REQUIRED
              : shippingCode
                ? SHIPPING_ADDRESS_404[shippingCode]
                : undefined
          throw new ShataleApiError({
            code: shippingCode ?? SHIPPING_ADDRESS_UNRECOGNISED.code,
            message: known?.message ?? SHIPPING_ADDRESS_UNRECOGNISED.message,
            suggested_fix: known?.suggested_fix ?? SHIPPING_ADDRESS_UNRECOGNISED.suggested_fix,
            ...(requestId ? { request_id: requestId } : {}),
            ...(shippingCode === 'shipping_address_missing' && shippingAction ? { next_action: shippingAction } : {}),
          })
        }
        // SHAT-9109: the person blocked the purchase's shop. Said in this server's own words: the API's
        // prose is not passed on.
        if (checkoutIdentity404 && res.status === 404 && identityCode) {
          throw new ShataleApiError({
            code: identityCode,
            ...CHECKOUT_IDENTITY_404[identityCode],
            ...(requestId ? { request_id: requestId } : {}),
          })
        }
        // Согласованный отказ доносится ДОСЛОВНО и НЕ попадает в наш конверт. Иначе именованное
        // предупреждение «не повторяй на живом ключе» становится «проверь id в пути» — то есть
        // указанием смотреть ровно не туда.
        if (forwarded) {
          const named = forwardedRefusal(forwarded, requestId, personMessage, this.keyKind())
          if (named) throw named
        }
        const mapped = mapHttpError(res.status, method, path, requestId, { addressing, keyKind: this.keyKind() })
        // SHAT-9109: any other 404 on the checkout-identity route is the ordinary caller-id answer, plus
        // one sentence: an identity that could not be read is no reason to type another email.
        if (checkoutIdentity404 && res.status === 404) {
          const e = mapped.toStructured()
          throw new ShataleApiError({ ...e, suggested_fix: e.suggested_fix + CHECKOUT_IDENTITY_NOT_FOUND_FIX_SUFFIX })
        }
        throw mapped
      }

      // /!\ THE PCI SCRUB IS APPLIED HERE, ON EVERY RESPONSE, AND THAT IS THE WHOLE CHANGE.
      //
      // It used to be called at four tool call sites, while its own comment claimed the global form:
      // "NO TOOL RESULT CARRIES A NUMBER+CVV PAIR". True of the function; false of the server. Every
      // other tool returned the upstream body unfiltered, and a tool written tomorrow got nothing.
      //
      // One door. A new tool cannot miss it by not knowing it exists, and its absence is visible in
      // one place instead of by auditing every handler. Nothing legitimate is lost: no tool needs a
      // PAN in its RESULT — card_number is an INPUT to sandbox_simulate_authorization — and last4 is
      // derived before the deletion so an agent can still tell two cards apart.
      //
      // /!\ THE `await` IS NOT THIS CHANGE'S, AND BOTH HALVES OF THIS LINE ARE LOAD-BEARING.
      //
      // `await` belongs to the request-timeout fix: without it `finally` clears the abort timer the
      // moment the try block RETURNS a promise, so the timeout covered the headers and not the body,
      // and an upstream that stalled mid-body hung the agent for ever. `redactPurchaseCard` is this
      // change: the PCI scrub applied once, here, instead of at four tool call sites.
      //
      // They arrived as separate pull requests and conflicted on exactly this line, as predicted and
      // rehearsed before either was merged. Taking either side alone compiles, passes most of the
      // suite, and silently restores one of the two defects. Keep both.
      // ⚠️ THE PATH IS PASSED NOW, BECAUSE THE QUESTION IS WHOSE CARD IT IS (SHAT-2610). The scrub
      // was shape-based and could not tell the card we issued — a tool we handed the agent so it
      // could pay — from the customer's own instrument, which is never ours to show. Provenance is
      // what we know for certain; a field in the body is not (`merchant_locked` was removed by
      // SHAT-2710).
      return redactPurchaseCard(await res.json(), path)
    } finally {
      clearTimeout(timeout)
    }
  }

  // ---- Purchase flow ----

  async requestPurchase(input: PurchaseInput): Promise<unknown> {
    // The one genuine create on the money path: a constant collection address, no id from the
    // caller anywhere in it. A 404 here is about the deployment.
    return this.request('POST', '/v1/purchases', toPurchaseWireBody(input, true), 'fixed')
  }

  // ⚠️ `publisherUserId` TRAVELS AS THE QUERY the API's person scope reads (shatale-api
  // GetPurchaseStatus / AwaitApproval: r.URL.Query().Get("publisher_user_id"), SHAT-3991, required
  // behind a switch from SHAT-4785). A query, not a body, because these are GETs. `undefined` is the
  // DEPRECATED transition (person-scope.ts): the request goes out exactly as 1.2.x sent it, with no
  // query at all rather than an empty parameter the API would treat the same but the wire would
  // record as an intent we did not have.
  async getPurchaseStatus(id: string, publisherUserId?: string): Promise<unknown> {
    return this.request(
      'GET',
      `/v1/purchases/${encodeURIComponent(id)}${personQuery(publisherUserId)}`,
      undefined,
      'caller-id',
    )
  }

  /**
   * Ask the API to wait, briefly, for the person to answer.
   *
   * ⚠️ ONE CALL OF THIS IS NOT THE WHOLE WAIT. The API bounds its own wait to well under the 30s
   * this client allows every request (SECURITY.md promises that bound, for the stated reason that a
   * stalled backend must not hang the agent), and answers `still_waiting` when its budget runs out.
   * The caller loops. That is deliberate: the guarantee stays true word for word, and the tool above
   * this one is what turns several bounded calls into one wait the agent sees.
   */
  async awaitPurchaseApproval(
    id: string,
    publisherUserId?: string,
  ): Promise<{ outcome: string; reason?: string; purchase?: unknown; approved_at?: unknown }> {
    // approved_at (SHAT-9162): with reason approved_getting_card only, when the person approved; may be absent.
    return this.request(
      'GET',
      `/v1/purchases/${encodeURIComponent(id)}/await-approval${personQuery(publisherUserId)}`,
      undefined,
      'caller-id',
    ) as Promise<{ outcome: string; reason?: string; purchase?: unknown; approved_at?: unknown }>
  }

  // ⚠️ THE PERSON GOES IN THE QUERY AND IN THE BODY, THE SAME STRING. The API reads the body field
  // today (SHAT-3991) and is taught the query on this route by SHAT-4785 (a body that disagrees with
  // the query is refused 400, equal is fine), so which of the two a given server version reads is the
  // API's to change; sending both means neither side of that change leaves a cancel unscoped. A cancel
  // gives up the right to spend, and the one unscoped outcome here is another person's purchase gone.
  async cancelPurchase(id: string, reason?: string, publisherUserId?: string): Promise<unknown> {
    // SHAT-2633: a cancel is a state change on the money path. Without a key a retry is
    // indistinguishable from a second intent — the sentence that ticket uses to explain why this
    // one mattered, and the reason "all" was in SHAT-1104's title.
    return this.request(
      'DELETE',
      `/v1/purchases/${encodeURIComponent(id)}${personQuery(publisherUserId)}`,
      {
        reason,
        idempotency_key: deriveOperationKey('cancel_purchase', id),
        ...(publisherUserId === undefined ? {} : { publisher_user_id: publisherUserId }),
      },
      'caller-id',
    )
  }

  // ---- Credentials ----

  async requestCredentials(input: CredentialInput): Promise<unknown> {
    // SHAT-1685: the backend REQUIRES idempotency_key (credentials.go:57 -> 400 without it), so an
    // explicit key wins and otherwise we derive one. Unlike purchases (eternal de-dup is correct),
    // credential de-dup is (agent_id, key) FOREVER while the credential itself EXPIRES - an
    // eternally-stable key would forever replay an expired credential and permanently block
    // re-issuing for the same (user, agent, merchant).
    //
    // SHAT-1686: THE WINDOW IS ANCHORED TO THE FIRST REQUEST, NOT TO A CLOCK GRID.
    //
    // This used to hash a wall-clock hour bucket, `floor(now / 3_600_000)`, with the comment
    // "rapid retries within the hour de-dup (no accidental double-mint)". That claim was false at
    // the one place a grid can fail, and false for the retry most likely to be an accident: two
    // calls TWO SECONDS apart, at 10:59:59 and 11:00:01, landed in different buckets and minted a
    // second live credential. Measured before it was changed - the test that shows it is in
    // tests/unit/credential-idempotency-window.test.ts and it failed on the old code.
    //
    // /!\ AND THE FIX THE TICKET PROPOSED - "a principled TTL-aligned window" - WOULD NOT HAVE
    // FIXED IT. Aligning the grid to the credential TTL moves the boundary; it does not remove it.
    // Any `floor(now / period)` splits two calls that straddle a multiple of `period`, however
    // small the gap between them. The defect is the GRID, not its size, so changing the size would
    // have closed the ticket and left the failure.
    //
    // An anchored window has no boundary to straddle: the first call starts the window, every
    // repeat inside it gets the same key, and the window ends one credential-lifetime later - which
    // is when replaying would hand back something expired.
    //
    // /!\ WHAT THIS STILL DOES NOT FIX, said here rather than discovered later: the memo is
    // per-PROCESS. Two agent processes asking for the same credential still derive different keys
    // and still double-mint, because nothing outside this process knows the first request happened.
    // Closing that needs the backend to de-dup on (publisher_user_id, agent_id, merchant_domain)
    // while a credential is live, or to expose a lookup for one - neither exists today.
    if (input.idempotency_key) {
      return this.request(
        'POST',
        '/v1/credentials',
        { ...input, idempotency_key: input.idempotency_key },
        'fixed',
      )
    }

    const now = Date.now()
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.publisher_user_id,
          input.agent_id,
          input.merchant_domain,
          input.purpose,
        ]),
      )
      .digest('hex')

    for (const [k, v] of this.credentialKeys) {
      if (v.expiresAt <= now) this.credentialKeys.delete(k)
    }

    let entry = this.credentialKeys.get(fingerprint)
    if (!entry || entry.expiresAt <= now) {
      // The anchor. `now` appears ONCE, when the window opens, and never again for this
      // fingerprint - that is the whole difference from a grid, where it was consulted on every
      // call and could change the answer between two of them.
      entry = {
        key:
          'mcp-cred-' +
          createHash('sha256').update(fingerprint + ':' + now).digest('hex').slice(0, 32),
        expiresAt: now + ShataleClient.DERIVED_KEY_WINDOW_MS,
      }
      // Cap before inserting. Map preserves insertion order, so the oldest goes first; every
      // entry still live is a window someone may retry into, so this is a last resort rather than
      // routine - at 512 distinct (user, agent, merchant, purpose) tuples inside one hour, in one
      // process, something else is already wrong.
      if (this.credentialKeys.size >= ShataleClient.MAX_CREDENTIAL_KEYS) {
        const oldest = this.credentialKeys.keys().next().value
        if (oldest !== undefined) this.credentialKeys.delete(oldest)
      }
      this.credentialKeys.set(fingerprint, entry)
    }

    return this.request('POST', '/v1/credentials', { ...input, idempotency_key: entry.key }, 'fixed')
  }

  // SHAT-7667: the person goes in the query when given, and NOTHING is added when not (no empty parameter).
  async getCredentialStatus(id: string, publisherUserId?: string): Promise<unknown> {
    return this.request('GET', `/v1/credentials/${encodeURIComponent(id)}${personQuery(publisherUserId)}`, undefined, 'caller-id')
  }

  // Emails received on a credential's relay address (verification/OTP mail). Publisher-scoped
  // by the API key on the backend; the agent reads the code it needs to finish signup.
  async getCredentialEmails(id: string, publisherUserId?: string): Promise<unknown> {
    return this.request('GET', `/v1/credentials/${encodeURIComponent(id)}/emails${personQuery(publisherUserId)}`, undefined, 'caller-id')
  }

  // ---- Checkout identity ----

  // Returns the two honest identities for a purchase's checkout: billing_identity (Shatale, the
  // cardholder on the purchase's card) and merchant_customer_identity (the end-user / buyer). Live money
  // path (agent-scoped by the API key's publisher); no card credentials here.
  // The reveal path the redaction allowlist has been holding open since SHAT-2610. `redact.ts:71`
  // lists it with the comment "for when the client learns to call it" — this is the client learning.
  //
  // ⚠️ WHY THIS GOES THROUGH `request` LIKE EVERYTHING ELSE, AND MUST. The PCI scrub is applied ONCE,
  // in `request` (client.ts:277), and it decides by PROVENANCE: `pathReturnsOurCard(path)`. A method
  // that fetched this path any other way — its own fetch, a different helper — would return the PAN
  // having passed no boundary at all, and nothing in the type system would say so. The scrub is not a
  // filter this method opts into; it is the door this method must not walk around.
  //
  // The endpoint is agent-scoped and journalled: every call writes card_credential_access_logs
  // (apps/api/internal/purchases/pgx/card_reveal_repo.go:149). It returns this card's PAN, expiry and
  // CVV and NOT `three_ds_password` — that removal is the point of SHAT-2323.
  //
  // ⚠️ `publisherUserId` TRAVELS AS THE QUERY PARAMETER shatale-api's person gate reads
  // (RevealCard: r.URL.Query().Get("publisher_user_id"), SHAT-4016). A query, not a body, because this
  // is a GET. The scrub decides on the path WITHOUT the query (redact.ts pathReturnsOurCard splits on
  // '?'), so this does not move the call off the allowlist.
  //
  // reveal_card always passes it (required since SHAT-8736; the tool refuses a call without it before
  // reaching here). `undefined` still builds no query at all — not an empty parameter, which the API
  // trims to "" and treats the same, but which would make the wire record lie about intent.
  //
  // ⚠️ `pageCurrency` IS THE OPEN PAGE'S CURRENCY, AND ITS ABSENCE MUST BE A BARE PATH — NOT AN EMPTY
  // PARAMETER (SHAT-8390). shatale-api reads an empty value as "not asked" and serves the reveal by
  // compatibility, so `?page_currency=` would behave exactly like no gate while READING, on the wire
  // and in the access log, as a gate that was asked and passed. The parameter is therefore built only
  // when there is a value, and a blank one is no value — the same rule `publisherUserId` states above,
  // for the same reason.
  async getCardCredentials(id: string, publisherUserId?: string, pageCurrency?: string): Promise<unknown> {
    const query: string[] = []
    if (publisherUserId !== undefined) {
      query.push(`publisher_user_id=${encodeURIComponent(publisherUserId)}`)
    }
    const currency = (pageCurrency ?? '').trim()
    if (currency !== '') {
      query.push(`page_currency=${encodeURIComponent(currency)}`)
    }
    return this.request(
      'GET',
      `/v1/purchases/${encodeURIComponent(id)}/card-credentials` +
        (query.length === 0 ? '' : `?${query.join('&')}`),
      undefined,
      // The id is the CALLER'S — the same fact the checkout-identity sibling states. Left unstated it
      // defaults to 'unknown', and the commonest refusal of this tool (a 404 on somebody else's
      // purchase id) would answer with a sentence that admits both causes instead of naming one.
      'caller-id',
    )
  }

  // ⚠️ `publisherUserId` TRAVELS EXACTLY AS IT DOES FOR THE CARD (SHAT-6105). shatale-api's
  // CheckoutIdentity reads the person from the query of this route (personScopeOfRequest) and gates
  // the read with PurchaseBelongsToPerson — but an EMPTY scope passes that gate without reading the
  // row, so until this client sent it, the buyer's name and email went to any caller holding the
  // publisher's key and a purchase id. `undefined` is the deprecated transition: the request goes out
  // exactly as 1.3.0 sent it, with no query at all.
  async getCheckoutIdentity(id: string, publisherUserId?: string): Promise<unknown> {
    // The id sits in the MIDDLE and the path ends in a noun — the shape that fooled the old
    // heuristic in both of its incarnations. It is still a caller's id.
    return this.request(
      'GET',
      `/v1/purchases/${encodeURIComponent(id)}/checkout-identity` +
        (publisherUserId === undefined ? '' : `?publisher_user_id=${encodeURIComponent(publisherUserId)}`),
      undefined,
      'caller-id',
      // SHAT-9109: a 404 here can mean the person blocked the purchase's shop (errors.ts).
      'checkout-identity',
    )
  }

  // SHAT-6291: GET /v1/purchases/{id}/shipping-address — the person's delivery address, released only
  // for a purchase that is payment_ready while the person's account is active; every read is journaled by the API and visible
  // to the person. The person travels as ?publisher_user_id= exactly as for the card and the checkout
  // identity. Read-only: no address ever goes the other way through this server.
  async getShippingAddress(id: string, publisherUserId?: string): Promise<unknown> {
    return this.request(
      'GET',
      `/v1/purchases/${encodeURIComponent(id)}/shipping-address` +
        (publisherUserId === undefined ? '' : `?publisher_user_id=${encodeURIComponent(publisherUserId)}`),
      undefined,
      'caller-id',
      'shipping-address',
    )
  }

  // ---- Common ----

  async listMCCCodes(query?: string): Promise<unknown> {
    // /!\ THIS LINE IS OUTSIDE THE try ON PURPOSE, AND IT IS THE ONLY WAY THIS METHOD THROWS.
    // encodeURIComponent raises URIError on an unpaired surrogate, and that is a fact about the
    // caller's string, not about the API — so it must NOT be answered with the built-in list and a
    // "the lookup failed" note, which would blame the deployment for a bad query. The tool layer
    // refuses it by name (MALFORMED_QUERY). Moving this inside the try would silently convert a
    // malformed query into a confident, wrong answer.
    const qs = query ? `?q=${encodeURIComponent(query)}` : ''
    try {
      // `qs` is a filter, not an address: the route is constant and carries no id. The old
      // heuristic (any non-POST → "verify the id") told a caller to check an id this call
      // does not have.
      return await this.request('GET', `/v1/mcc-codes${qs}`, undefined, 'fixed')
    } catch (err) {
      // F-008/F-011: fall back to the built-in list rather than failing — this is static
      // reference data and an agent looking up "which code is gambling" should not be
      // blocked by a network hiccup.
      //
      // But it SAYS SO. The fallback used to be silent, which made every answer read as
      // if it came from the server; review measured that /v1/mcc-codes does not exist on
      // the deployment at all, so the fallback fires every single time and nothing said
      // so. "Error reads as data" is the worst failure mode for a caller that cannot ask
      // a follow-up question — so the reason travels with the answer.
      //
      // ⚠️ THE REASON, NOT THE EXCEPTION. The caught error is not even bound here any more, and
      // that is deliberate: this used to interpolate `err.message` into `_note`, which handed the
      // agent whatever text fetch happened to throw — measured against the published 1.0.2, an
      // API URL carrying a password put that password into a result with `isError` unset. Every
      // other failure in this package goes through `errorResult`, which echoes nothing by
      // construction; this path bypassed that guard purely by being a success. The note keeps the
      // FACT and drops the prose — see BUILT_IN_MCC_NOTE in errors.ts.
      //
      // ⚠️ BUT "NOT TO THE AGENT" IS NOT THE SAME AS "NOWHERE", AND FOR ONE RELEASE IT WAS. With
      // `err` unbound the exception was destroyed at the moment it was caught, while the note went
      // on telling the operator that "the server-side log has the detail" — and for the usual
      // causes here (DNS, connection refused, timeout) NO SERVER WAS REACHED, so no server-side log
      // exists to have it. The fallback answers as a success, so nothing downstream reports a
      // problem either: a deployment where /v1/mcc-codes is simply absent looks completely healthy
      // from every direction at once.
      //
      // stderr is the channel that separates the two audiences. Under stdio MCP the protocol owns
      // stdout and stderr goes to the host's own log, out of the model's context — the same channel
      // src/index.ts already uses to refuse a start and say why. The operator gets the exception;
      // the agent still gets only the fact.
      //
      // ⚠️ AND WHAT GOES TO stderr IS UNFILTERED, WHICH IS DELIBERATE AND WORTH SAYING OUT LOUD.
      // Every other egress in this package is scrubbed — redactPurchaseCard on every response,
      // redactLongDigitRuns on validation messages, errorResult echoing nothing by construction.
      // This line is the exception: describeErrorChain flattens the whole cause chain verbatim, so
      // if SHATALE_API_URL carries credentials they appear here, and whatever a future runtime puts
      // in a `cause` appears here too.
      //
      // That is the correct trade for THIS audience and only this one. The operator supplied
      // SHATALE_API_URL themselves, the host's log is their own machine, and a redacted diagnostic
      // is frequently a useless one — the point of the line is to tell DNS, refusal and timeout
      // apart. It must never be widened to a channel the model reads.
      //
      // Unfiltered is not unescaped: the chain is text written by fetch, by the API and by whatever a
      // future cause holds, so it goes through forLog — quoted, one line, every character still there
      // (SHAT-4307). A newline in it would otherwise start a line this server did not write.

      console.error(
        `list_mcc_codes: the /v1/mcc-codes lookup failed, serving this package's built-in ISO ` +
          `18245 list instead. Reason: ${forLog(describeErrorChain(err))}`,
      )
      return {
        ...(ShataleClient.filterBuiltInMCC(query) as Record<string, unknown>),
        _source: 'built-in',
        _note: BUILT_IN_MCC_NOTE,
      }
    }
  }

  /** Built-in MCC code list used as fallback when API is unavailable */
  private static readonly BUILT_IN_MCC: Array<{ code: number; description: string; category: string }> = [
    { code: 4511, description: 'Airlines, Air Carriers', category: 'travel' },
    { code: 4722, description: 'Travel Agencies and Tour Operators', category: 'travel' },
    { code: 4816, description: 'Computer Network/Information Services', category: 'technology' },
    { code: 5111, description: 'Stationery, Office Supplies', category: 'office' },
    { code: 5311, description: 'Department Stores', category: 'retail' },
    { code: 5411, description: 'Grocery Stores, Supermarkets', category: 'food' },
    { code: 5541, description: 'Service Stations (Fuel)', category: 'auto' },
    { code: 5699, description: 'Miscellaneous Apparel and Accessory Shops', category: 'retail' },
    { code: 5732, description: 'Electronics Stores', category: 'retail' },
    { code: 5734, description: 'Computer Software Stores', category: 'technology' },
    { code: 5812, description: 'Eating Places, Restaurants', category: 'food' },
    { code: 5814, description: 'Fast Food Restaurants', category: 'food' },
    { code: 5816, description: 'Digital Goods: Games', category: 'digital' },
    { code: 5817, description: 'Digital Goods: Applications', category: 'digital' },
    { code: 5818, description: 'Digital Goods: Large Digital Goods Merchant', category: 'digital' },
    { code: 5921, description: 'Package Stores, Beer, Wine, Liquor', category: 'restricted' },
    { code: 5943, description: 'Stationery Stores, Office and School Supply', category: 'office' },
    { code: 5993, description: 'Cigar Stores and Stands', category: 'restricted' },
    { code: 5999, description: 'Miscellaneous and Specialty Retail Stores', category: 'retail' },
    { code: 6011, description: 'Financial Institutions: Automated Cash Disbursements', category: 'financial' },
    { code: 6051, description: 'Non-Financial Institutions: Foreign Currency, Money Orders', category: 'financial' },
    { code: 7011, description: 'Hotels, Motels, Resorts', category: 'travel' },
    { code: 7273, description: 'Dating and Escort Services', category: 'restricted' },
    { code: 7372, description: 'Computer Programming, Data Processing', category: 'technology' },
    { code: 7512, description: 'Automobile Rental Agency', category: 'travel' },
    { code: 7941, description: 'Commercial Sports, Athletic Fields', category: 'entertainment' },
    { code: 7995, description: 'Gambling — Betting/Casino/Lottery', category: 'restricted' },
  ]

  private static filterBuiltInMCC(query?: string) {
    const list = ShataleClient.BUILT_IN_MCC
    if (!query) return { codes: list, source: 'built-in' }
    const q = query.toLowerCase()
    const filtered = list.filter(
      m => m.description.toLowerCase().includes(q) || m.category.includes(q) || String(m.code).includes(q),
    )
    return { codes: filtered, source: 'built-in' }
  }

  // ---- Sandbox ----
  //
  // These map to the sandbox routes the backend serves: the side-effect-free policy engine and the
  // SandboxOnly-gated lifecycle helpers.
  //
  // ⚠️ CORRECTED (SHAT-2621, 2026-08-27). This said the removed methods were built "against
  // endpoints that were never deployed". They were not: /v1/sandbox/reset is registered at
  // apps/api/main.go:4838 behind SANDBOX_CANCEL_ROUTES_ENABLED, parsed fail-closed, and answers 404
  // in production only because the flag is off — while POST /v1/sandbox/users answers 401 on the
  // same host, which is the control that tells "not mounted" from "wrong host".
  //
  // The second copy of this claim lived in src/tools/sandbox.ts and is corrected there too. Both
  // were written from one measurement and both outlived it; fixing one and not the other is the
  // failure this repository has hit repeatedly.

  /**
   * Run the policy engine without side effects (no ledger, no outbox, no
   * money). amount is an integer minor-unit value per the backend
   * sandboxAuthRequest struct. Test cards: 4242… force-approve, 4000…0002
   * force-decline, neutral (e.g. 4111…) → real policy decides.
   */
  async sandboxSimulateAuthorization(input: SandboxAuthInput): Promise<unknown> {
    return this.request(
      'POST',
      '/v1/sandbox/authorizations',
      {
        agent_id: input.agent_id,
        amount: input.amount,
        currency: input.currency,
        mcc: input.mcc,
        merchant_name: input.merchant_name,
        card_number: input.card_number,
      },
      'fixed',
    )
  }

  /**
   * Create a sandbox test agent (POST /v1/sandbox/agents). The route takes sandbox keys only and
   * always makes a sandbox agent; it reads its idempotency key from the BODY field idempotency_key,
   * like POST /v1/sandbox/users.
   *
   * The key covers name AND description, not the name alone. A retry of the same call is the same
   * intent and replays the agent already created. The same name with another description is another
   * request: keyed on the name alone it would be refused as a reused key, and the agent would be left
   * with a conflict it cannot resolve through this tool. Agent names are not unique, so it creates a
   * second agent instead.
   *
   * addressing is 'fixed': the path is a constant collection address and the body names no
   * existing record.
   */
  async createSandboxAgent(name: string, description: string): Promise<unknown> {
    return this.request(
      'POST',
      '/v1/sandbox/agents',
      {
        name,
        ...(description ? { description } : {}),
        idempotency_key: deriveOperationKey('sandbox_create_agent', name, description),
      },
      'fixed',
    )
  }

  /**
   * ⚠️ THESE TWO ARE POSTs THAT DO NOT CREATE, AND THAT IS THE WHOLE OF SHAT-2678.
   *
   * A caller-supplied id sits in the middle of each path and the last segment is a verb, so both
   * looked like creates to a heuristic reading the tail of the string — and both were answered
   * "nothing in your request is wrong". apps/api api/v1/sandbox.go returns 404 here when the user
   * or purchase is absent, belongs to another publisher, or lives in the other environment: all
   * things the caller can check, and the only things it can.
   */
  /**
   * Create the publisher's OWN sandbox user, with the delegation that lets it buy.
   *
   * ⚠️ THIS IS THE FIRST STEP OF THE PUBLISHER'S PATH, AND IT WAS MISSING FROM THIS CLIENT. Without
   * it a publisher had to call the API by hand, outside the tools — which is precisely what the
   * owner's rule forbids: the concierge must use only what an external publisher has.
   *
   * One call provisions the lot (apps/api/api/v1/sandbox.go): the user, the publisher_user_links
   * row as 'verified', the profile and 3DS flags when `onboarded` is set, and an ACTIVE sandbox
   * delegation with a default budget. It is idempotent on all of them, so a demo can re-run.
   *
   * `agentId` is REQUIRED by the backend, and its error text explains why that is not a formality:
   * a sandbox user linked WITHOUT a delegation is found by the purchase and blocked with
   * delegation_unavailable. The agent is created first — with sandbox_create_agent, or by a person
   * in the publisher console — and its id passed here, never invented.
   *
   * addressing is 'fixed': the path carries no caller id. An agent_id that names no agent of this
   * publisher is NOT a route 404: the API answers it with the domain code agent_not_found, which
   * request() forwards before this addressing is consulted (FORWARDED_CODES in errors.ts).
   */
  async createSandboxUser(
    userId: string,
    agentId: string,
    opts: { onboarded?: boolean; currency?: string } = {},
  ): Promise<unknown> {
    return this.request(
      'POST',
      '/v1/sandbox/users',
      {
        user_id: userId,
        agent_id: agentId,
        onboarded: opts.onboarded ?? true,
        ...(opts.currency ? { currency: opts.currency } : {}),
        // SHAT-2633. This route is already idempotent server-side, which is a property of the
        // backend today and not a promise to this client — the key makes the guarantee ours.
        idempotency_key: deriveOperationKey('create_sandbox_user', userId, agentId),
      },
      'fixed',
    )
  }

  async sandboxCompleteOnboarding(userId: string): Promise<unknown> {
    // SHAT-2633: a write that builds the state a demo depends on.
    return this.request(
      'POST',
      `/v1/sandbox/users/${encodeURIComponent(userId)}/onboarding`,
      { idempotency_key: deriveOperationKey('sandbox_complete_onboarding', userId) },
      'caller-id',
    )
  }

  async sandboxApprovePurchase(purchaseId: string): Promise<unknown> {
    // ⚠️ SHAT-2633, AND THE MOST SERIOUS OF THE SET: THIS ISSUES A CARD.
    //
    // It was absent from the ticket's own list of four write tools — the same way cancel_purchase
    // fell out of SHAT-1104's list, one level up. A repeat without a key is indistinguishable from
    // a second intent, which is verbatim the argument that ticket makes for caring about
    // cancel_purchase, and it applies here with money attached.
    return this.request(
      'POST',
      `/v1/sandbox/purchases/${encodeURIComponent(purchaseId)}/approve`,
      { idempotency_key: deriveOperationKey('sandbox_approve_purchase', purchaseId) },
      'caller-id',
    )
  }
}
