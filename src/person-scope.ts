import type { ToolCallResult } from './types.js'
import { requireId } from './validate.js'
import { forLog } from './log-value.js'

// The person on the three purchase-access tools — get_purchase_status, await_purchase_approval,
// cancel_purchase (SHAT-4788, the client half of shatale-api SHAT-4785).
//
// 🔴 WHAT WAS MISSING. A publisher API key is ONE key for ALL of a publisher's people, so these three
// calls — which take only a purchase id — could read or cancel ANY of the publisher's people's
// purchases by id. The API can scope each of them to the person (`publisher_user_id`, the same string
// the purchase was requested for) and from SHAT-4785 it can REQUIRE it behind a switch; a call without
// it is then answered 404 "purchase not found", byte for byte the answer for a purchase that does not
// exist. An agent on a version that never sends it would read its own live purchase as nonexistent.
//
// ⚠️ THE SAME TRANSITION reveal_card went through (reveal.ts, SHAT-3023; closed there by SHAT-8736), ON PURPOSE. Absent is served exactly as
// 1.2.x served it and says so, in two places: the result's `_meta` (the caller reads its own result) and
// stderr (the operator reads the process log). Present but unusable — empty, whitespace, not a string —
// is REFUSED: a caller that tried to name a person and got it wrong made a mistake, and serving it
// unscoped would hide the mistake behind the path meant for callers that never knew the field.
// shatale-api counts the same event (`event=purchase_access_without_person_scope`, by route); when that
// is zero after this release is in use, the field becomes required here and the API's switch goes on.

export const ACCESS_WITHOUT_PERSON_DEPRECATION_CODE = 'purchase_access_without_person'

export function accessWithoutPersonDeprecation(tool: string): string {
  return (
    `${tool} was called without publisher_user_id. This still works but is DEPRECATED: pass the ` +
    'publisher_user_id the purchase was requested for. Without it the API can check only the ' +
    'publisher, not the person, and a future release will refuse the call.'
  )
}

/** The schema fragment every one of the three tools carries. */
export const PUBLISHER_USER_ID_PROPERTY = {
  type: 'string' as const,
  description:
    'The same publisher_user_id the purchase was requested for (the person it belongs to). Pass it: ' +
    'the API then answers only for that person\'s purchase. Omitting it still works for now but is ' +
    'DEPRECATED and will become an error.',
}

export type PersonScope =
  | { ok: true; person: string | undefined }
  | { ok: false; result: ToolCallResult }

/**
 * Read the person out of the tool arguments. Absent → `person: undefined` and ONE stderr line (this
 * call, not each poll of an await); present → validated by the same `requireId` as every id here.
 *
 * `hosted` — the person is the one the request's token was granted for, and the API takes
 * them from the grant. Nothing is read from the arguments (the hosted
 * roster refuses the field before this runs), nothing is deprecated, and NOTHING IS WRITTEN: in the hosted
 * server no value a caller sent reaches stderr.
 */
export function readPerson(args: Record<string, unknown>, tool: string, purchaseId: string, hosted = false): PersonScope {
  if (hosted) return { ok: true, person: undefined }
  if (args.publisher_user_id === undefined) {
    // The purchase id is the CALLER'S and requireId only trims it: forLog quotes and escapes it
    // (SHAT-4307) so a newline inside cannot end this line and start one the server did not write.
    process.stderr.write(
      `shatale-mcp-server: DEPRECATED — ${tool} for purchase ${forLog(purchaseId)} without ` +
        `publisher_user_id; served unscoped. ${accessWithoutPersonDeprecation(tool)}\n`,
    )
    return { ok: true, person: undefined }
  }
  const person = requireId(args, 'publisher_user_id')
  if (!person.ok) return person
  // ⚠️ THE VALUE AS GIVEN, NOT `person.value`. requireId TRIMS, to decide whether the field is usable;
  // the API stores the person UNNORMALISED and compares it EXACTLY as sent, so a person created as
  // " alice " is found only by " alice ". Sending the trimmed form would turn a valid, validated person
  // into the API's indistinguishable 404 (found by round-1 review). requireId has proved it is a
  // non-blank string, so the cast is the checked value, untouched.
  return { ok: true, person: args.publisher_user_id as string }
}

/** Put the deprecation on a result that was served without the person (never in the hosted server). */
export function markServedWithoutPerson(result: ToolCallResult, tool: string, person: string | undefined, hosted = false): ToolCallResult {
  if (person === undefined && !hosted) {
    result._meta = {
      deprecation: { code: ACCESS_WITHOUT_PERSON_DEPRECATION_CODE, message: accessWithoutPersonDeprecation(tool) },
    }
  }
  return result
}

/** `?publisher_user_id=…` for a person, '' for none — the query form of the field. */
export function personQuery(person: string | undefined): string {
  return person === undefined ? '' : `?publisher_user_id=${encodeURIComponent(person)}`
}

// ── SHAT-7667: the same person on the two credential reads ─────────────────────────────────────────
//
// get_credential_status and get_credential_emails took only a credential id. The API reads the person
// from `?publisher_user_id=` on both routes and, once CREDENTIAL_STATUS_REQUIRE_PERSON_SCOPE /
// CREDENTIAL_EMAILS_REQUIRE_PERSON_SCOPE are on in production, refuses a request without it with 400
// "publisher_user_id is required: the credential belongs to one person" (status) / "...the mail belongs
// to one person" (emails). Same transition as the purchase tools: absent is still served and says so
// (stderr + `_meta.deprecation`); present but blank / not a string is refused before anything is sent;
// present is sent AS GIVEN (never trimmed). The wording is the credential's own: nothing here claims a
// purchase.

export const CREDENTIAL_ACCESS_WITHOUT_PERSON_DEPRECATION_CODE = 'credential_access_without_person'

export function credentialAccessWithoutPersonDeprecation(tool: string): string {
  return (
    `${tool} was called without publisher_user_id. This still works but is DEPRECATED: pass the ` +
    'publisher_user_id the credential was requested for. Without it the API can check only the ' +
    'publisher, not the person the credential (and its mail) belongs to, and once the API requires ' +
    'the person the call will be refused with 400.'
  )
}

/** The schema fragment of get_credential_status and get_credential_emails. */
export const CREDENTIAL_PUBLISHER_USER_ID_PROPERTY = {
  type: 'string' as const,
  description:
    'The same publisher_user_id the credential was requested for (the person the credential belongs ' +
    'to). Pass it: the API then answers only for that person\'s credential. Omitting it still works ' +
    'for now but is DEPRECATED and will be refused once the API requires it.',
}

/** readPerson for a credential id: same rules, credential wording, credential deprecation code. */
export function readCredentialPerson(args: Record<string, unknown>, tool: string, credentialId: string, hosted = false): PersonScope {
  // Hosted: as readPerson — the person comes from the grant, and nothing is written.
  if (hosted) return { ok: true, person: undefined }
  if (args.publisher_user_id === undefined) {
    process.stderr.write(
      `shatale-mcp-server: DEPRECATED — ${tool} for credential ${forLog(credentialId)} without ` +
        `publisher_user_id; served unscoped. ${credentialAccessWithoutPersonDeprecation(tool)}\n`,
    )
    return { ok: true, person: undefined }
  }
  const person = requireId(args, 'publisher_user_id')
  if (!person.ok) return person
  // As given, not trimmed: the API compares the person exactly as stored.
  return { ok: true, person: args.publisher_user_id as string }
}

/** Put the credential deprecation on a result that was served without the person. */
export function markCredentialServedWithoutPerson(result: ToolCallResult, tool: string, person: string | undefined, hosted = false): ToolCallResult {
  if (person === undefined && !hosted) {
    result._meta = {
      deprecation: {
        code: CREDENTIAL_ACCESS_WITHOUT_PERSON_DEPRECATION_CODE,
        message: credentialAccessWithoutPersonDeprecation(tool),
      },
    }
  }
  return result
}
