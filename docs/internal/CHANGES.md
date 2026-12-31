# Internal change log — shatale-mcp-server

Not shipped: `docs/` is outside the npm `files` list. The repository is public, so write entries as
you would for a public reader — no card-lifecycle mechanics, limits, issuer internals or credentials.
History before 2.1.2 is in git history (the former CHANGELOG.md).

## [Unreleased]
- **A card made without a question no longer reads as a person who has not answered.** `await_purchase_approval` now
  names the API's new reason `not_required_getting_card` on `still_waiting`: no approval is needed and the card is
  being prepared. `next_step` says to call again now and to ask the person nothing. An API that does not send the
  reason answers as before. (SHAT-9795)
- **An agent that cannot type the card no longer sends the person to the app for it.** Beside "this purchase can't be
  finished here", the instructions on connect, the description of `request_purchase`, the pay step in `next_step` and
  the Hermes example now say that the Shatale app does not show the card for a purchase. Text only. (SHAT-9775)

## [2.4.0] — 2026-12-30
- **The package names itself for the official MCP Registry.** `mcpName` in `package.json` and `name` in `server.json` are
  now `com.shatale/shatale-mcp-server`, and `server.json` lists the hosted server, `https://mcp.shatale.com`, beside
  the npm package. The npm package name is unchanged.
- **An agent that cannot type a card number is told what to do instead.** The instructions on connect, the
  description of `request_purchase` and the pay step in `next_step` now say: do not call `reveal_card`, tell the
  person the purchase cannot be finished here, and offer to cancel it with `cancel_purchase`, which releases the hold. Text only. (SHAT-9775)
- **A cancel that cannot finish right now is said as such.** `cancel_purchase` now hands on the API's
  `cancel_deferred_try_later` (409) by name, with what Shatale said for the person: nothing was cancelled, the
  purchase is still active, and the same cancel can go through in a few minutes. It used to reach the agent as the
  generic `API request failed (HTTP 409)`, which reads as a final refusal. (SHAT-9459)
- **A second, identical purchase is a new purchase, not a replay of the first.** When the caller passes no
  `idempotency_key`, `request_purchase` no longer derives one from the purchase's fields: it makes a new random key for
  each call (same `mcp-` shape). A key derived from the fields made the same order placed again days later return the
  earlier purchase instead of creating one. A caller's own `idempotency_key` is still sent as it is, so a caller that
  retries with the same key still gets the same purchase. A call is sent once; nothing is retried inside it.
  Compatibility: an agent that calls `request_purchase` again without a key after an answer it did not receive is no
  longer de-duplicated by this server — duplicates sent close together are caught by the API. The key that was sent
  — the one made for the call or the caller's own — now comes back as `idempotency_key` in the answer and in the
  error, whatever went wrong after it was made (a network error, a timeout, a 5xx, a refusal); a key in the API's
  answer does not replace it. An agent that repeats a purchase after a network error or a timeout passes that key and
  gets the same purchase back. When no reply arrived that says what happened (a network error, a timeout, a 5xx
  — a 502 or 504 from a proxy is a lost reply too — or an answer that could not be read), the error's
  `suggested_fix` now says so: it is not known whether the purchase was made, retry with that `idempotency_key` to
  get the same purchase back, do not retry without it, and do not tell the person nothing was bought. Where the API
  answered with a reason, its own advice is kept. A call refused before anything was sent carries no key.
  (SHAT-9503)
- **Every tool says whether it reaches beyond Shatale.** Each tool now carries `openWorldHint` next to `readOnlyHint` and
  `destructiveHint`: `true` for `request_purchase`, `reveal_card`, `request_temporary_credentials` and
  `get_credential_emails` — what they do or return lives at a shop — and `false` for every other tool. Some plugin
  directories require all three hints, and a missing `openWorldHint` is read as `true`. (SHAT-9462)
- **A purchase waiting for the person ends the agent's turn when its app does not wait.** On the hosted server the
  API now says whether the person's app keeps waiting in its own turn. When it does not, `request_purchase` answers
  a purchase waiting for approval with a `next_step` that has the agent ask the person to approve it in the Shatale
  app, end its turn, and check `get_purchase_status` in the next one; on a second purchase at a shop the reason comes
  first. Apps that wait in their turn, and calls with an API key, are unchanged. (SHAT-9472)
- **The hosted checkout reads no longer warn of a refusal they could never avoid.** In the hosted server the
  person comes from the sign-in, so `get_checkout_cardholder` and `get_checkout_customer` are always called without
  `publisher_user_id`. They no longer carry the `checkout_identity_without_person` deprecation there; with an API key
  the call without the person still carries it. (SHAT-9471)
- **Two more card hand-out refusals say why.** When another request is getting the same purchase's card at that
  moment, or Shatale has taken the card out of use, the agent now gets that reason and what to do next, instead of
  the generic conflict that ended in "retry".
- **A revealed card comes with: never write its details in a message or a note.** The `next_step` beside the card
  revealed by `reveal_card` now opens with "Never write the card number, expiry date or CVC in your messages or notes;
  type them only into the shop's payment form.", before the step about saving the card. The Hermes example says the
  same to the operator. (SHAT-9319)
- **Untick the save-card box first.** The note that comes with a revealed card now tells the agent to untick any
  option to save the card or its details before choosing a country or filling in the address, not only before paying:
  on some checkouts changing the country hides that option while it stays ticked.
- **A purchase refused because the agent's cards are busy speaks of all its cards.** An agent may now hold up to three
  cards, so the `next_step` of a `request_purchase` answered `blocked` with `block_reason` `agent_card_busy` and a
  `blocking_purchase_id` no longer speaks of one card or names the earlier purchase in the sentence. It now says: "All
  of your cards are busy with your earlier purchases that haven't finished yet. Wait until one of them finishes (check
  with get_purchase_status), then request this purchase again. No money was held for this one." The id stays in the
  `blocking_purchase_id` field. The text without it (a resting card) is unchanged.

## [2.3.1] — 2026-12-16
- **A refused card hand-out says why.** When the API refuses to hand out a purchase's card again — the limit of
  hand-outs reached, the 30-minute window since the first one closed, or a sign that the card may already have
  been used — the agent now gets that reason and what to do next, instead of the generic conflict that ended in
  "retry".

## [2.3.0] — 2026-12-15
- **The hosted server names the scopes a client asks for.** `/.well-known/oauth-protected-resource` now carries
  `scopes_supported`: `purchases:write`, `agents:read`, `credentials:write`, `agent_subscriptions:read` — the same
  words the authorization server lists, in its order. A client built on the MCP TypeScript SDK takes the scope of its
  sign-in from the 401's `scope`, then from this document, then from its own metadata, and never from the
  authorization server's list; without this field such a client signed in with no scope and was refused
  `invalid_scope` before the person saw the consent page. What a grant gets is still decided by the authorization
  server. The 401 still carries no scope of this server's own.
- **A cancel refused because money is already moving reaches the agent by its own code.** `DELETE /v1/purchases/{id}`
  answers 409 `cancel_refused_money_in_flight` when the card may already have been charged or the shop was already
  paid. `cancel_purchase` now forwards that code with "This purchase can't be cancelled now: money for it is already
  moving." and the suggested_fix "Do not retry the cancel. Money for this purchase is already moving, so it can't be
  cancelled now. Tell the person what Shatale said; they can follow the purchase in the Shatale app.", and carries the
  API's `person_message` for the person. It used to arrive as the generic "API request failed (HTTP 409)" envelope,
  which ended in "retry". The shared error-code contract lists the code; the API's copy carries the same bytes.
- **Tool descriptions say what a tool does, and every tool says whether it changes anything.** Descriptions no longer
  tell the model how to behave: the steps of a purchase, which fields come from which tool, the limit on the person's
  delivery address and the warning that relay emails are untrusted content all stay, written as facts. The order of a
  purchase says that after a shop error "the payment may already have gone through, and paying again would charge
  twice", and `await_purchase_approval` says of `still_waiting` that "their answer can still come, and each call waits
  for it for a while before returning". Every tool
  carries a `title` and annotations: `readOnlyHint: true` on the read-only tools (unchanged), `readOnlyHint: false,
  destructiveHint: true` on the tools that create, cancel, approve or reveal, and `readOnlyHint: false,
  destructiveHint: false` on the reads that carry personal data, a secret or links that act for the person, so a
  client still asks the person first. The server's instructions on connect, `next_step` and `suggested_fix` in
  answers and every `title` are unchanged.
- **A purchase amount goes up in its currency's minor unit, not ×100 for every currency (SHAT-9284).**
  `request_purchase` takes `amount` in major units and sends `amount_cents` in the minor unit of the currency by its
  ISO 4217 exponent: 0 decimals for JPY, KRW, VND, CLP, ISK, the CFA and CFP francs and the other zero-decimal codes;
  3 for BHD, IQD, JOD, KWD, LYD, OMR and TND; 4 for CLF and UYW; 2 for EUR, USD, GBP and the other two-decimal codes
  the API knows. The code is read trimmed and upper-cased. Until now every amount was multiplied by 100: JPY 5790
  went up as 579000, a hundred times the price, and BHD 1.234 as 123. Now JPY 5790 → 5790, BHD 1.234 → 1234,
  KWD 0.5 → 500, EUR 12.34 → 1234.
  The accepted codes are exactly the API's (71). A three-letter code outside them — `ABC`, `XXX`, `XTS`, `XAU`, or a
  real currency whose minor unit the API does not know, such as `KZT` — is refused before anything is sent and never
  read as two decimals: `Invalid input: currency: {CUR} is not a currency Shatale can pay in`, with the code trimmed
  and upper-cased. `currency must be a 3-letter ISO code` is now said only of input that is not three letters
  (`EURO`, empty, digits). An amount with more decimals than its currency has (JPY 1.5, EUR 1.005, BHD 1.2345) is
  refused before anything is sent instead of being rounded: `Invalid input: amount: amount has too many decimal
  places: {CUR} amounts have at most {n} (e.g. {example})`, the example being 1234, 84.31, 1.234 or 1.2345 for 0, 2,
  3 or 4 decimals. Floating noise such as 0.1 + 0.2 is not a decimal.
  The upper bound is unchanged for two-decimal currencies — 100,000 EUR, as before — and is now held as the same
  10,000,000 minor units for every currency: 10,000,000 JPY, 10,000 BHD. The refusal names it in the currency:
  `amount exceeds maximum (100,000 EUR)` (it said `(100,000)` whatever the currency).
  For a two-decimal currency the figure sent, and so the derived idempotency key, is exactly what it was, so a retry
  of a purchase started on an earlier version still de-duplicates. For a zero-, three- or four-decimal currency the
  derived key changes, because the old one was derived from the wrong figure: a retry across the upgrade of such a
  purchase is not matched to it.
- **A purchase refused because the agent's own card is busy says what to do.** When `request_purchase` is answered
  `blocked` with `block_reason` `agent_card_busy` (the agent's own card is held by an earlier purchase of the agent
  that has not finished, or is resting; nothing was held on the person's card), the answer carries `next_step`. With
  `blocking_purchase_id` it says: "Your own card is busy with your earlier purchase {id}, which has not finished.
  Finish it, or cancel it with cancel_purchase and that purchase_id, then call request_purchase again with the same
  details — this purchase resumes. No money was held." Without it: "Your own card is resting and cannot be used for a
  new purchase right now. Call request_purchase again later with the same details — this purchase resumes. No money
  was held." The id is put into the sentence only when it has the shape of a purchase id. A `next_step` the API wrote
  is kept; no other block reason gets one. `tests/fixtures/api/mcp_wire_responses.json` is the API's new copy.
- **The card is "taking longer than usual" counted from the person's yes.** With reason `approved_getting_card`,
  the API's `still_waiting` now carries `approved_at` (when the person approved, ISO 8601 UTC). The 60 seconds after
  which `next_step` says "The person approved, but the card is taking longer than usual. …" are counted from it, so a
  restart of this server, a second server process, or an agent that comes back a minute after the approval no longer
  counts from zero. When `approved_at` is absent (an API that does not write it yet, or a moment it could not read),
  is not a time, or is later than this server's clock, the count is the one this server has seen, as before.
  `approved_at` reaches the agent as the API wrote it. No words, field names or error codes change.
- **`await_purchase_approval` no longer answers `still_waiting` in the same bytes every time.** An agent host that
  marks a third identical tool result in a row as a loop (Hermes v1.0.0) told the agent to stop waiting, over our
  `next_step`. A `still_waiting` answer now carries `checked_at` (when this server got the API's answer, ISO 8601
  UTC). While the person has not answered, and while the card of an approved purchase is being prepared, it also
  carries `waited_seconds` (whole seconds since the purchase's `created_at`), absent when that time is missing or
  later than the check. `next_step` says which wait it is: "Still waiting for the person's answer ({n} s so far).
  Call await_purchase_approval again now; they answer in Shatale." with {n} = `waited_seconds`; with reason
  `approved_getting_card`, "The person approved. Shatale is getting the card ready; this takes seconds. …", and
  from 60 seconds of it seen by this server, "The person approved, but the card is taking longer than usual. …".
  Any other `still_waiting` (a requirement not met yet, an email to send, an unknown reason) says no time. Nothing
  else in the API's answer changes, and no error code changes.
- **A shop the person blocked is said to the agent.** When `GET /v1/purchases/{id}/checkout-identity` answers 404
  `shop_blocked_by_person`, `get_checkout_customer` and `get_checkout_cardholder` answer with that code and: "The
  person has blocked this shop in Shatale, so there is no email to give it. Stop here and tell the person. Don't use
  another email." Any other 404 on that route keeps the usual answer about the id, with "Don't use another email."
  added. The code is read on this route only; the shared error-code contract lists it.
- **`await_purchase_approval` answers before a 60-second timeout cuts it.** Each call to the API can take up to
  the client's 30-second bound, and the wait used to check its 50-second budget only after an answer: with
  answers at ~25 s a third call began at ~49 s and the tool answered at ~73 s, after the client or a load
  balancer had already closed the request at 60 s. A call is now begun only if, run to that bound, it still ends
  within 55 seconds of the start; with the API's usual answers the tool says `still_waiting` by ~50 s. The
  five-minute wait for a client that asked for progress stays on stdio and the single-key HTTP transport, and is
  bounded the same way; the hosted server never takes it, because it answers in one JSON response and progress
  cannot reach the client.
- **The agent is told the order of a purchase, and that the person answers in Shatale.** `request_purchase`'s
  description begins with the order (its sentence "paying at the merchant is the next step, yours to take", which
  said the order in one step, is removed). `await_purchase_approval` says that `still_waiting` means there is no
  card yet and to call again right away without asking the person, and that reason `approved_getting_card` means
  the person already approved. Answers carry a `next_step`: on `request_purchase` with `pending_approval` (wait);
  on `await_purchase_approval` with `still_waiting` (call again now). On `request_purchase` at `payment_ready` and
  on `await_purchase_approval` `approved` at `payment_ready` the pay step is CONDITIONAL — pay only if you have not
  submitted payment yet, and a status that stays `payment_ready` after paying does not mean it failed — because a
  replay with the same key and a repeated wait answer the same way after the payment as before it. There is no
  pay step at all when the purchase is not ready (`is_ready: false`) or any of `money_not_collected`,
  `money_may_have_moved`, `last_checkout_refusal`, `person_payment`, `issuer_refusal`, `parked_for_review`,
  `person_refund` is present with a value other than null, false or empty. A
  `next_step` the API writes itself is kept. The server gives the same order as `instructions` on connect, in
  every mode that serves all the tools it names (hosted; sandbox; live with money) — not in guest mode. On the
  hosted server only, `get_checkout_customer` says the person already agreed to share their name and email with
  the shop when they connected the agent. The Hermes example skill's Procedure follows the same order.
- **A second purchase at a shop tells the agent to wait for the person.** When `request_purchase` is answered
  with status `pending_approval` and `second_purchase_at_shop: true` (the person already has a purchase at that
  shop that hasn't finished), the answer reaches the agent unchanged with a `note` after it: wait for the
  person's answer with `await_purchase_approval`, and don't request it again. A `note` the API wrote itself is
  kept. The copy of the API's answer fixture is taken again from the commit that adds the mark.
- **Hosted mode presents a client certificate to the Shatale API.** The hosted server reaches the API
  through a load balancer that verifies a client certificate (mutual TLS). Every request it relays now goes
  over TLS 1.2 or newer with the pair from `SHATALE_MCP_CLIENT_CERT` and `SHATALE_MCP_CLIENT_KEY` (PEM);
  the service identity header is sent as before. Without a usable pair the hosted server refuses to start
  and names the two variables. Nothing changes for stdio or for the single-key HTTP transport, which do not
  load any of this.
- **Hosted mode listens on 9443 by default** (`SHATALE_MCP_HTTP_PORT` still sets it), the port its load
  balancer forwards to and checks `/healthz` on. The single-key HTTP transport keeps `3000`.
- **A `Dockerfile` for the hosted server.** Production dependencies only, an unprivileged user, a health
  check on `/healthz` over the server's own TLS. No secret is in the image. The npm package is unchanged.
- **A tool marked read-only is checked to send no write.** A client such as Hermes with `trust: untrusted`
  runs a tool marked `readOnlyHint: true` without asking the person, so a new test calls every tool the
  server advertises with that hint against a stand-in API and fails on any POST, PUT, PATCH or DELETE it
  sends — save the sandbox authorization simulation, whose POST records nothing. Which tools carry the hint
  is unchanged. Tests only: no behaviour changed.
- **The Hermes example says which tools Hermes asks about, and gives the wait for approval room.** With
  `trust: untrusted` Hermes runs the read-only reference tools without asking and asks before the others,
  including some that only read, on purpose. `await_purchase_approval` can wait five minutes, which is
  Hermes's default MCP call timeout; the example now sets `timeout: 360` so the call returns `still_waiting`
  instead of failing. Documentation only.
- **The Hermes example names the command Hermes Agent v1.0.0 uses: `/reload mcp`.** The earlier name,
  `/reload-mcp`, now only answers that it has been renamed and reloads nothing. Documentation only.
- **Two source comments no longer carry an internal tracking number.** Comments only: no behaviour changed.

## [2.2.1] — 2026-12-08
- **A purchase refused because spending for personal accounts is switched off now says so.** The API
  answers such a purchase with the code `personal_spending_unavailable`. It used to reach the agent as the
  generic refusal — "API request failed (HTTP 422)… check your API key and request parameters, then retry" —
  so the agent learned neither that the purchase was not made and nothing was charged, nor that a retry
  cannot succeed. The agent now gets the API's own message and advice for it: do not retry, and tell the
  person their purchase was not made and nothing was charged. The shared list of forwarded codes gains this
  one entry.
- **The list of refusal codes the API sends gains `personal_spending_unavailable`** in the contract file both
  repositories keep. No behaviour changed by that line alone.
- **The answers the API writes on the purchase routes are checked against what the agent receives.** A copy
  of the API's response fixture is kept in the tests, byte for byte, with the commit and checksum it came
  from; every key of every answer of the purchase routes must reach the agent through the tools unchanged.
  Tests only: no behaviour changed.

## [2.2.0] — 2026-12-06
- **A purchase refused because the publisher's account is suspended or closed now says so.** The API
  answers with the codes `publisher_suspended` and `publisher_closed`. Both used to reach the agent as the
  generic refusal, whose advice is to check the ids and the key's scope — for a key that is fine. The agent
  now gets its own message and advice for each: do not retry and do not replace the key, and tell the person
  that nothing is wrong with their own account or card. The shared list of forwarded codes gains these two
  entries.
- **The sandbox can create its own test agent: `sandbox_create_agent`.** With a sandbox key the assistant
  can now create the agent that `sandbox_create_user` needs, instead of stopping or inventing an id. The
  tool is not available with a live key. A repeat of the same call returns the same agent.
- **An agent that does not exist is named as such.** The API answers an unknown agent id with the code
  `agent_not_found`. It used to reach the assistant as "nothing in your request is wrong" from
  `sandbox_create_user` and as a bare "HTTP 400" from `request_purchase`. Now both say "agent does not
  exist", with advice that depends on the key: create the agent in the sandbox, ask for it otherwise. The
  shared list of forwarded codes gains this one entry.
- **A purchase refused because the agent's spending policy is archived now says so.** The API answers such
  a purchase with the code `policy_archived`. It used to reach the agent as the generic refusal, whose advice
  ends in "then retry" — and a retry never succeeds here, because an archived policy does not come back on
  its own. The agent now gets its own message and advice: do not retry, and tell the person that the agent's
  publisher needs to give it a new policy or remove the agent. The shared list of forwarded codes gains this
  one entry.
- **Hosted mode (`SHATALE_MCP_HOSTED=1`), the server Shatale runs for people's own agents.** It is a new
  entry point and changes nothing for stdio or for the single-key HTTP transport. It is an OAuth protected
  resource:
  - it answers a request without a token with `401` and the address of its protected-resource metadata;
  - it serves that metadata (RFC 9728);
  - it passes the person's token to the API together with its own service identity, and relays the API's
    verdict as `401 invalid_token` or `403 insufficient_scope`. It never puts a scope in a `401`.

  It holds no key: it refuses to start with `SHATALE_API_KEY` set. It serves TLS itself: it refuses to
  start without a certificate, and has no plain-HTTP listener. Each request gets its own API client and
  tools; nothing from one person's request is kept for another's, including the memory of revealed card
  numbers, which is off in this mode. The person and the agent are the ones the token was granted for, so
  the tools neither offer nor accept `publisher_user_id` and `agent_id`. Nothing a caller sends is written
  to the output: a failed request leaves one line with the error's class and the request id.
- **Internal: the list-tools and call-tool handlers live in one module (`src/tool-server.ts`)**, shared by
  the existing server and the hosted one, so they cannot dispatch differently. One behaviour change: a
  tool name that is a property of a plain object (`constructor`, `toString`) is now "Unknown tool" instead
  of reaching that property.

## [2.1.6] — 2026-12-01
- **A card number this server revealed to you is now removed from every other answer it gives.**
  `reveal_card` hands the number to the caller that asked for it — that is what the tool is for. Until
  now, the same number could come back in a FREE-TEXT field of a different tool's answer (a note, a memo,
  an element of a list), because the scrub recognised a card by the NAME of the field it sat in. It is now
  also recognised by its value: the exact number that was revealed, in any way it is written — run
  together, in groups separated by spaces, dashes, dots, slashes or non-breaking spaces, in fullwidth
  digits, or escaped as `\uXXXX` in a JSON body. The surrounding text is left as it is; only the number
  is replaced.
- **Wherever it sits, not only in a value.** The number is removed from the KEY of an object as well as
  from text inside it, from a JSON number (sixteen digits fit one exactly), and from the texts of an
  error — including the "not found" message, which repeats the identifier the caller sent. Two keys that
  reduce to the same text both keep their values; nothing is dropped in silence.
- **And removed from this server's own stderr.** A caller that passes a revealed number where an
  identifier is expected no longer sees it echoed in the deprecation line. Ordinary identifiers are still
  printed in full.
- **Nothing else is touched.** A number this server did not reveal is left alone, and so is any other
  digit sequence — an order reference of sixteen digits is not a card and is not treated as one. There is
  no format guessing here: the server removes what it handed out, and only that.
- **Cost does not grow with the number of cards a session has revealed.** The search walks the text once
  and asks a set, rather than scanning the text once per remembered number: measured 0.1 ms for a
  2000-character string whether one number is remembered or two thousand (it was 517 ms for two thousand
  before the change).

## [2.1.5] — 2026-11-23
- **Behaviour change.** `reveal_card` now requires `publisher_user_id`. A call without it is refused
  before any request is sent, with an argument error that names the field; a call that passes it is
  served exactly as before. Callers that omitted the field must now pass it. The stderr and `_meta`
  deprecation notice for the old call is gone (SHAT-8736).
- Packaging check: the pack-contents gate reads the shape of `npm pack --json` as npm 12 writes it, and
  npm is pinned to 12.2.3 where the gate runs. The tarball contents are unchanged (SHAT-8133).

## [2.1.4] — 2026-11-22
- `reveal_card` takes an optional `page_currency`: the currency the open checkout page charges in, as
  the page states it. Shatale compares it with the currency the purchase was priced in and refuses the
  reveal when they differ. Omit it and the tool behaves exactly as before (SHAT-8390).
- Eight tools now carry the MCP annotation `readOnlyHint: true`: `explain_shatale`,
  `simulate_purchase_flow`, `generate_policy_template`, `list_capabilities`, `list_mcc_codes`,
  `search_merchants`, `get_merchant_details`, `sandbox_simulate_authorization`. A client may call these
  without asking first. No tool that changes state or answers with card, personal or sign-in data
  carries it; a test pins the exact list (SHAT-8729).
- That refusal now reaches the agent by name — `currency_mismatch_purchase_canceled` or
  `currency_mismatch_hold_stands` — with guidance that says not to retry, instead of the generic 409
  envelope that suggested one. A sentence written for the person travels beside it as `person_message`
  when the API sends one. The shared error-code contract gains both codes (SHAT-8390).
- The third refusal of the same check, `page_currency_not_convertible` (the page's currency could not
  be turned into a safe limit; the card was not issued and the purchase was cancelled), now reaches the
  agent by name with its `person_message`, instead of the generic 409 envelope. The shared contract
  already listed the code; it now lists it as forwarded too (SHAT-8390).
- `page_currency` is refused unless it is a three-letter currency code. A symbol such as `$`, a word,
  or a value with stray characters is not a code, and passing one on would have been read as a
  mismatch — which cancels the purchase. Nothing is sent; omit the field instead of guessing
  (SHAT-8390).
- Packaging: the tarball holds exactly the compiled `.js` and `.d.ts` that `src/` builds, plus
  LICENSE, README.md, SECURITY.md, server.json and package.json. `npm run build` empties `dist/` first;
  `files` no longer takes the whole of `dist/` (test files and dot-paths are excluded); source maps,
  which pointed at sources the package never carried, are no longer shipped; and `prepack` refuses a
  tarball that differs from what `src/` builds (`npm run gate:pack`) (SHAT-8133).
- Test: the card text in `explain_shatale` and SECURITY.md must equal the approved text as a whole (whitelist); the earlier word-pattern refusal is replaced, so an added sentence in any words fails (SHAT-8370).
- Every tool now carries a short public summary as its MCP `title` (for example `search_merchants`:
  "Searches the merchant catalog."), for listings people read. The `description` written for the
  model is unchanged. A test pins each tool's approved text (SHAT-8734).

## [2.1.3] — 2026-11-16
- Card handling text in `explain_shatale` and SECURITY.md now states the card's guarantee to the person
  (never charged more than the approved purchase amount) and no longer describes card lifetimes
  (SHAT-8370).
- The published package carries no source comments (`removeComments`), checked by a test over `dist/`.
  Comments that described card internals were rewritten in the source (SHAT-8313, SHAT-8333).
- `request_purchase`: the API's 409 `unresolved_payment_on_a_failed_purchase` reaches the agent by
  name with its own guidance (do not retry, tell the person to contact support) instead of the generic
  409 envelope that suggested a retry. The shared error-code contract gains the code (SHAT-8325).

## [2.1.2] — 2026-11-10
- Card handling text in `explain_shatale`, README and SECURITY.md corrected: the person's own card is
  never returned; the card Shatale issues for a purchase is returned in full on the reveal path.
  Earlier wording that card numbers are never returned was wrong and is removed.
- CHANGELOG.md removed from the package; this internal log replaces it (SHAT-8315).
