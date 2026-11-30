import { scrubRevealedValues } from './revealed-pans.js'

/**
 * A value from outside, made safe to stand inside ONE line of this server's stderr (SHAT-4307).
 *
 * stderr is read line by line — the host's log viewer, `grep`, a collector that ships one record per
 * line. A value interpolated as is (a purchase id from the model, a parser message quoting the
 * client's frame, an exception chain written by fetch or the API) could carry a newline, and the text
 * after it read as a line this server never wrote.
 *
 * So the value is JSON-encoded — quoted, with \n, \r and the C0 controls escaped, and decodable back
 * exactly by JSON.parse — and then the characters JSON.stringify leaves RAW are escaped too:
 * DEL and the C1 controls (U+007F–U+009F, including NEL U+0085), the line and paragraph separators
 * U+2028/U+2029, and the bidi marks and overrides that reorder what a reader sees. Measured before
 * this was written: JSON.stringify("a\u2028b\u2029c\u0085d\u007fe\u202ef") keeps all five raw.
 *
 * ⚠️ IT WAS ESCAPING ONLY, AND THAT SENTENCE IS NOW WRONG — it said "what must not reach a log at all
 * (a card) is decided elsewhere and is not this function's job". True while nothing here could tell a
 * card from an order reference. It no longer is: the server remembers the numbers reveal_card handed
 * out, so the ONE value it must never print is known exactly, by value, with no guessing about format.
 *
 * The removal belongs here and not at the call sites, for the reason reveal.ts gives about the response
 * scrub: one door. A model that was handed a number and pastes it back as a purchase id reaches stderr
 * through this function — measured on 2.1.4 (SHAT-8737, finding (a)): the deprecation line in
 * person-scope.ts printed the argument verbatim, because forLog quotes and escapes but keeps every
 * character. Put the removal in one call site and the next line somebody writes leaks again.
 *
 * Escaping still happens, and first: a value is made safe for one line, THEN a remembered number is
 * taken out of it. An operator still reads everything else in full.
 */
const LEFT_RAW_BY_JSON = /[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g

export function forLog(value: unknown): string {
  const escaped = JSON.stringify(String(value)).replace(
    LEFT_RAW_BY_JSON,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  // After escaping, so a number split by an escape sequence is still found: the scrub's own
  // normalisation resolves `\uXXXX` before it looks.
  return scrubRevealedValues(escaped)
}
