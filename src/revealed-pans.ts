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
function normaliseWithMap(text: string): { chars: string[]; origin: number[] } {
  const chars: string[] = []
  const origin: number[] = []
  let i = 0
  while (i < text.length) {
    const escape = /^\\u([0-9a-fA-F]{4})/.exec(text.slice(i, i + 6))
    if (escape) {
      chars.push(String.fromCharCode(parseInt(escape[1], 16)))
      origin.push(i)
      i += 6
      continue
    }
    // ⚠️ ONE CODE POINT AT A TIME, NOT ONE CODE UNIT. An emoji is a surrogate PAIR — two code units — and
    // the first version walked units, so "4242 😀 4242 4242 4242" counted the gap as three units and
    // stopped matching a number the regex with the `u` flag had caught before the rewrite. Astral
    // characters are not exotic in a note somebody typed; the review measured exactly this string.
    const cp = text.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    // Fullwidth digits U+FF10–U+FF19 fold to their ASCII counterparts.
    chars.push(cp >= 0xff10 && cp <= 0xff19 ? String(cp - 0xff10) : ch)
    origin.push(i)
    i += ch.length
  }
  // One past the end, so a match that reaches the last character has an end offset to map.
  origin.push(text.length)
  return { chars, origin }
}

const remembered = new Set<string>()
// The lengths present in `remembered`, so the one-pass search knows which windows to try.
const rememberedLengths = new Set<number>()
// The same numbers as DOUBLES, because a body is scrubbed after JSON.parse and the parse is where
// precision goes (see isRevealedNumber).
const rememberedAsNumbers = new Set<number>()

// In the HOSTED server this memory is OFF. It would hold, in one
// process, the card numbers of every person served — and scrub one person's number out of another's answers.
// What it protected there is covered by the rule that no caller value is written at all; the stdio package
// keeps it. Switched off once, at the start of the hosted process, before any request.
let memoryOn = true

/** Turn the memory off for the rest of the process (hosted mode only), dropping anything already held. */
export function turnOffRevealedPanMemory(): void {
  memoryOn = false
  forgetRevealedPans()
}

/** Record a number this server handed to the agent, so it can be removed from everything else. */
export function rememberRevealedPan(value: unknown): void {
  if (!memoryOn) return
  if (typeof value !== 'string') return
  const digits = digitsOf(value)
  // A short run is not a card and would turn into a pattern that eats ids: the shortest card number in
  // use is 12 digits (Maestro), and this module is for cards this platform issued.
  if (digits.length < 12) return
  remembered.add(digits)
  rememberedLengths.add(digits.length)
  rememberedAsNumbers.add(Number(digits))
}

/** Forget everything — for tests, and for a server that should not carry a number across sessions. */
export function forgetRevealedPans(): void {
  remembered.clear()
  rememberedLengths.clear()
  rememberedAsNumbers.clear()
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
  // ⚠️ ONE PASS OVER THE TEXT, AND THE COST DOES NOT GROW WITH THE NUMBER OF CARDS REMEMBERED.
  //
  // The first version built one regex per remembered number and scanned the text with each. Measured:
  // 0.6 ms for one number, 21 ms for a hundred, 517 ms for 2001, against a 2000-character string — in a
  // process shared by every caller of the HTTP transport. The review named it as a tail and asked for a
  // cap; a cap is the wrong answer, because every form of it leaks. Refuse to add beyond N and number
  // N+1 is never scrubbed; evict the oldest and the evicted one is never scrubbed. Both trade a bounded
  // slowdown for an unbounded leak.
  //
  // So the search no longer iterates the numbers at all. It walks the text once, finds each RUN of digits
  // (digits with up to three non-alphanumeric characters between them — the same tolerance the detector
  // uses), and asks the SET whether any window of that run's digits is a number we handed out. Lookups,
  // not scans: the lengths of the remembered numbers are a handful, the set is a hash.
  const { chars, origin } = normaliseWithMap(text)
  const cuts: Array<{ from: number; to: number }> = []
  const lengths = [...rememberedLengths].sort((a, b) => b - a)

  const isDigit = (c: string) => c >= '0' && c <= '9'
  let i = 0
  while (i < chars.length) {
    if (!isDigit(chars[i])) {
      i += 1
      continue
    }
    // Collect the run: digit positions, and where it ends in the normalised text.
    const at: number[] = []
    let j = i
    while (j < chars.length) {
      if (isDigit(chars[j])) {
        at.push(j)
        j += 1
        continue
      }
      // Up to three non-alphanumerics, and only if a digit follows them.
      let gap = 0
      while (gap < 3 && j + gap < chars.length && !/[\p{L}\p{N}]/u.test(chars[j + gap])) gap += 1
      if (gap > 0 && j + gap < chars.length && isDigit(chars[j + gap])) {
        j += gap
        continue
      }
      break
    }
    const digits = at.map((k) => chars[k]).join('')
    // 🔴 EVERY MATCH IN THE RUN, NOT THE FIRST. My first version of this loop took one match and then
    // abandoned the whole run (`break` out of both loops, then `i = j`). Measured on my own rewrite,
    // before the review got to it: `<card A> <card B>` is ONE run — a single space between digits — so
    // card B left verbatim, and so did the second copy of `<card A> <card A>`. A word between them hid
    // the bug, because a letter ends the run and the next one started a fresh scan.
    //
    // So the scan walks the run from left to right: at each position the LONGEST remembered number wins
    // (a number that is a prefix of another must not be cut in half), and after a match the window jumps
    // past it and keeps going to the end of the run.
    let a = 0
    while (a < digits.length) {
      let hit = 0
      for (const len of lengths) {
        if (a + len > digits.length) continue
        if (!remembered.has(digits.slice(a, a + len))) continue
        hit = len
        break
      }
      if (hit === 0) {
        a += 1
        continue
      }
      cuts.push({ from: origin[at[a]], to: origin[at[a + hit - 1] + 1] })
      // ⓘ `a += hit` rather than `a += 1` is SPEED, NOT BEHAVIOUR, and that is worth saying because a
      // mutant that changes it survives every case here — correctly. Starting one digit later can only
      // re-find a span overlapping the one just cut, and the merge below folds overlaps into one. So no
      // test can tell the two apart by output, and none pretends to: the jump states the intent (this
      // number is dealt with) and saves the rescan.
      a += hit
    }
    i = j
  }
  if (cuts.length === 0) return text
  cuts.sort((a, b) => a.from - b.from || b.to - a.to)
  const merged: Array<{ from: number; to: number }> = []
  for (const cut of cuts) {
    const last = merged[merged.length - 1]
    if (last && cut.from <= last.to) last.to = Math.max(last.to, cut.to)
    else merged.push({ ...cut })
  }
  let out = text
  for (let k = merged.length - 1; k >= 0; k -= 1) {
    out = out.slice(0, merged[k].from) + REMOVED_MARKER + out.slice(merged[k].to)
  }
  return out
}

/**
 * A number — a JSON number, not a string — that is one of the remembered ones.
 *
 * 🔴 SIXTEEN DIGITS FIT IN A JAVASCRIPT NUMBER EXACTLY, and that is why this exists: a card beginning
 * with 4 or 5 is below 2^53, so `ref: 4242424242424242` in a body holds the card with no loss at all.
 * The first version of the scrub looked at `typeof node === 'string'` and walked straight past it
 * (second hand on #142, blocker 2).
 */
export function isRevealedNumber(value: number): boolean {
  if (!Number.isFinite(value) || !Number.isInteger(value)) return false
  const abs = Math.abs(value)
  // The sign is not part of the number: `-4242…` carries the card exactly as `4242…` does, and the first
  // version rejected anything below zero — so a body with a negative ref passed through.
  //
  // 🔴 AND THE COMPARISON HAPPENS IN BOTH SPACES, BECAUSE THE PARSE IS WHERE PRECISION GOES. This scrub
  // runs AFTER JSON.parse. A card above 2^53 (9 007 199 254 740 991) cannot survive that parse: the
  // double holds a ROUNDED value, so `String(abs)` is not the digits we remembered, the string check
  // misses — and the rounded number goes out carrying the first ~15 digits of a real card. Sixteen
  // digits beginning with 4 or 5 are safely below the limit; what breaks are 17–19 digits (Maestro,
  // UnionPay, the 19-digit Visa range) and any 16-digit number from 9007… up.
  //
  // So the remembered numbers are also kept as doubles: `Number(digits)` loses precision the same way
  // the parse does, and the two rounded values meet. A neighbouring number that happens to round to the
  // same double is scrubbed too — accepted deliberately (the review's call): removing one number too
  // many is a cost, letting most of a card out is a breach.
  //
  // ⓘ AND THE COMPARISON IN NUMBER SPACE IS THE ONLY ONE NEEDED — the string check it replaced was kept
  // at first and measured redundant, which is why it is gone rather than carried as a second clause. The
  // reason it cannot ever catch anything extra: if `digits === String(abs)` then `Number(digits) === abs`,
  // because reading back the decimal form of a double gives that same double. So "the string matches"
  // implies "the number matches", never the reverse. (The TEXT scrub still needs the digit strings; it
  // is this NUMBER door that needed only one of the two.)
  return rememberedAsNumbers.has(abs)
}
