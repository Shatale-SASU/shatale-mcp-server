// The numbers THIS server handed out, and their removal from anything else it says.
//
// ⚠️ WHY A MEMORY AND NOT A PATTERN. The owner's rule of 11.10: our PAN, one format, exact scrubbing
// only. A "looks like a card" regex is forbidden here, and for a reason that is easy to miss — it fails
// in both directions at once. It misses a number written in a spelling nobody anticipated, and it
// mangles an order reference that happens to carry sixteen digits. So this module removes EXACTLY the
// numbers reveal_card handed to the agent, and nothing else: what it has not seen, it does not touch.
//
// The scrub by KEY in redact.ts stays and is unaffected. It answers a different question — "is this
// field a card number" — and the two together cover the two ways a PAN leaves: as the value of a field
// whose name we know, and as text inside a field whose name tells us nothing (`note`, `metadata.memo`,
// an element of an array). The second is what this module is for; it was measured leaking, in all ten
// spellings, by the canary in shatale-api (SHAT-8737, apps/concierge/__tests__).
//
// SCOPE, SAID PLAINLY: a number the server never revealed is not removed. That is the rule's boundary,
// not an oversight — the exact-value approach cannot know a value it was never given, and the
// alternative (a detector) was refused by the owner. A card arriving from somewhere else is out of this
// module's reach by design.

/** Digits only — the form a number is remembered and compared in. */
const digitsOf = (s: string): string => s.replace(/[^0-9]/g, '')

// Spellings this must catch, from the canary's own detector (apps/concierge/__tests__/_pan-forms.ts):
// digits separated by up to three non-alphanumeric characters, fullwidth digits, and `\uXXXX` escapes
// that are still text at this point because the body was read as a string somewhere upstream.
//
// ⚠️ THE TWO NORMALISATIONS MUST AGREE, AND THEY LIVE IN TWO REPOSITORIES. The canary decides a leak by
// its own copy of this; this module decides what to remove. If one learns a spelling the other does not,
// the canary either reddens on a clean build or passes a leak. Neither repository can import the other,
// so the agreement is kept by naming the source here and by the canary naming this module in its own
// comment. A new spelling is a change to BOTH.
const BETWEEN_DIGITS = '[^\\p{L}\\p{N}]{0,3}'

/**
 * The text with `\uXXXX` escapes resolved and fullwidth digits folded to ASCII, plus a map from each
 * index of the result to the index in the ORIGINAL where that character began.
 *
 * ⚠️ THE MAP IS THE POINT. A match is found in the normalised text, but the redaction must happen in the
 * original — ` ` is six characters there and one here, so an offset taken from the normalised
 * string would cut in the wrong place and leave half an escape behind (and, with it, digits).
 */
function normaliseWithMap(text: string): { normal: string; origin: number[] } {
  const normal: string[] = []
  const origin: number[] = []
  let i = 0
  while (i < text.length) {
    const escape = /^\\u([0-9a-fA-F]{4})/.exec(text.slice(i, i + 6))
    if (escape) {
      normal.push(String.fromCharCode(parseInt(escape[1], 16)))
      origin.push(i)
      i += 6
      continue
    }
    const code = text.charCodeAt(i)
    // Fullwidth digits U+FF10–U+FF19 fold to their ASCII counterparts.
    normal.push(code >= 0xff10 && code <= 0xff19 ? String(code - 0xff10) : text[i])
    origin.push(i)
    i += 1
  }
  // One past the end, so a match that reaches the last character has an end offset to map.
  origin.push(text.length)
  return { normal: normal.join(''), origin }
}

const remembered = new Set<string>()

/** Record a number this server handed to the agent, so it can be removed from everything else. */
export function rememberRevealedPan(value: unknown): void {
  if (typeof value !== 'string') return
  const digits = digitsOf(value)
  // A short run is not a card and would turn into a pattern that eats ids: the shortest card number in
  // use is 12 digits (Maestro), and this module is for cards this platform issued.
  if (digits.length < 12) return
  remembered.add(digits)
}

/** Forget everything — for tests, and for a server that should not carry a number across sessions. */
export function forgetRevealedPans(): void {
  remembered.clear()
}

/** How many numbers are remembered. Exported so a test can prove the memory filled, not assume it. */
export function revealedPanCount(): number {
  return remembered.size
}

export const REMOVED_MARKER = '[card number removed: it was revealed to you once, and not again here]'

/**
 * Remove every remembered number from `text`, in any spelling. Returns the text unchanged when nothing
 * is remembered or nothing matches — the common case, and it must stay cheap.
 */
export function scrubRevealedValues(text: string): string {
  if (remembered.size === 0 || text.length === 0) return text
  let out = text
  for (const digits of remembered) {
    out = removeOne(out, digits)
  }
  return out
}

function removeOne(text: string, digits: string): string {
  const { normal, origin } = normaliseWithMap(text)
  const re = new RegExp(digits.split('').join(BETWEEN_DIGITS), 'gu')
  let match: RegExpExecArray | null
  const cuts: Array<{ from: number; to: number }> = []
  while ((match = re.exec(normal)) !== null) {
    cuts.push({ from: origin[match.index], to: origin[match.index + match[0].length] })
    // A zero-length match cannot happen (the pattern holds at least one digit), so no manual advance.
  }
  if (cuts.length === 0) return text
  // Spliced from the end, so earlier offsets stay valid.
  let out = text
  for (let k = cuts.length - 1; k >= 0; k -= 1) {
    out = out.slice(0, cuts[k].from) + REMOVED_MARKER + out.slice(cuts[k].to)
  }
  return out
}
