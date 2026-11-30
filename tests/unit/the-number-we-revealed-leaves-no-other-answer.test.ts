import { describe, it, expect, beforeEach } from 'vitest'
import { redactPurchaseCard } from '../../src/redact.js'
import { forLog } from '../../src/log-value.js'
import { ShataleApiError } from '../../src/errors.js'
import {
  forgetRevealedPans,
  revealedPanCount,
  REMOVED_MARKER,
  scrubRevealedValues,
} from '../../src/revealed-pans.js'

/**
 * SHAT-8737 — THE NUMBER reveal_card HANDED OUT LEAVES BY NO OTHER DOOR.
 *
 * The scrub by KEY (number, card_number, pan, cvv, cvc) was the whole of it, and a number written into a
 * free field of a 2xx answer — `note`, `metadata.memo`, an element of an array — went to the agent
 * verbatim in all ten spellings. Measured by the canary in shatale-api
 * (apps/concierge/__tests__/a-revealed-card-number-stays-out-of-the-mcp-servers-own-output.test.ts),
 * which names each leak in WAITING_FOR_THE_EXACT_VALUE_SCRUB and reddens by name when one is fixed.
 *
 * The fix is by the EXACT value handed out, never by a format heuristic (the owner's rule of 11.10):
 * what the server has not revealed, it does not touch. Both halves of that are held below, because the
 * second is what makes the first safe to ship — a scrub that also ate order references would be worse
 * than the leak.
 *
 * ⚠️ TEST NUMBERS ONLY, AND THAT IS NOT A FORMALITY: this repository is PUBLIC. 4242… and 4111… are the
 * documented test cards; no other number may appear in this file, its commits, or its pull requests.
 */
const CARD = '4242424242424242'
const OTHER = '4111111111111111'
const REVEAL_PATH = '/v1/purchases/p_1/card-credentials'
const ANY_OTHER_PATH = '/v1/purchases/p_1'

/** The ten spellings the canary plants, by its own names. */
const grouped = (pan: string, sep: string) => pan.replace(/(\d{4})(?=\d)/g, `$1${sep}`)
const fullwidth = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)))
const SPELLINGS: ReadonlyArray<{ name: string; text: string }> = [
  { name: 'solid', text: CARD },
  { name: 'groups of four, space', text: grouped(CARD, ' ') },
  { name: 'groups of four, dash', text: grouped(CARD, '-') },
  { name: 'groups of four, dots', text: grouped(CARD, '.') },
  { name: 'groups of four, NBSP', text: grouped(CARD, ' ') },
  { name: 'groups of four, narrow NBSP', text: grouped(CARD, ' ') },
  { name: 'groups of four, slash', text: grouped(CARD, '/') },
  { name: 'fullwidth digits', text: fullwidth(CARD) },
  { name: 'fullwidth digits, groups of four, space', text: fullwidth(grouped(CARD, ' ')) },
  { name: 'groups of four, NBSP written as \\u00a0 in the JSON body', text: grouped(CARD, '\\u00a0') },
]

const reveal = () =>
  redactPurchaseCard({ pan: CARD, cvv: '123', exp_month: 12, exp_year: 2030, last4: '4242' }, REVEAL_PATH)

describe('the number reveal_card handed out', () => {
  beforeEach(forgetRevealedPans)

  it('✅ reaches the agent on the reveal path — the product, and the control for everything below', () => {
    // Without this, "the number is nowhere" would also hold for a scrub that ate it everywhere, and for
    // one that never ran at all.
    const out = reveal() as Record<string, unknown>
    expect(out.pan).toBe(CARD)
    expect(revealedPanCount(), 'the reveal must be remembered, or nothing below can be removed').toBe(1)
  })

  it('🔴 and then leaves no free field of any other answer, in any of the ten spellings', () => {
    for (const s of SPELLINGS) {
      forgetRevealedPans()
      reveal()
      const body = {
        status: 'paid',
        note: `the buyer said ${s.text} — keep for reference`,
        metadata: { memo: s.text },
        merchants: [`seen at ${s.text}`],
      }
      const out = redactPurchaseCard(body, ANY_OTHER_PATH) as typeof body
      const whole = JSON.stringify(out)
      // Compared on digits, so a spelling cannot hide the leak from the assertion the way it hid it from
      // the key scrub: every digit run of the card is gone, however it was written.
      expect(whole.replace(/[^0-9]/g, ''), s.name).not.toContain(CARD)
      expect(out.note, s.name).toContain(REMOVED_MARKER)
      expect(out.metadata.memo, s.name).toBe(REMOVED_MARKER)
      expect(out.merchants[0], s.name).toContain(REMOVED_MARKER)
      // What was around it stays: this removes a number, not a sentence.
      expect(out.note, s.name).toContain('keep for reference')
      expect(out.status, s.name).toBe('paid')
    }
  })

  it('🔴 touches NOTHING it did not hand out — the half that makes the other half safe', () => {
    reveal()
    const body = {
      // A number this server never revealed. By the owner's rule it is out of reach: exact value only,
      // and a detector was refused. Said plainly rather than left for a reader to discover.
      note: `another card ${OTHER} was mentioned`,
      // Sixteen digits that are not a card. A "looks like a card" regex would eat this, and that is the
      // defect we were told not to introduce.
      reference: '1234567890123456',
      memo: 'order 4242 for 4242 euros',
    }
    const out = redactPurchaseCard(body, ANY_OTHER_PATH) as typeof body
    expect(out.note).toContain(OTHER)
    expect(out.reference).toBe('1234567890123456')
    expect(out.memo).toBe('order 4242 for 4242 euros')
  })

  it('🔴 and is gone from stderr too: a model that pastes it back as a purchase id (finding (a))', () => {
    reveal()
    // forLog is the one door every outside value takes on its way to one line of stderr. 2.1.4 escaped
    // and kept every character, so the deprecation line in person-scope.ts printed the argument as given.
    const line = forLog(CARD)
    expect(line.replace(/[^0-9]/g, '')).not.toContain(CARD)
    expect(line).toContain(REMOVED_MARKER)
    // ✅ CONTROL: an ordinary id is still printed in full, quoted — the canary asserts exactly
    // `reveal_card for purchase "p_ok" without publisher_user_id`, and that line must keep working.
    expect(forLog('p_ok')).toBe('"p_ok"')
  })

  it('🔴 refuses to remember a short value, however it arrives — the mutant that survived', () => {
    // A surviving mutant found this gap: nothing held the twelve-digit floor, because nothing short
    // reaches rememberRevealedPan on today's happy path. A FAULTY upstream reaches it: an API that
    // answers `pan: "4242"` (a truncated field, a mock, a half-written migration) would have the server
    // remember "4242" and then strike it out of every later answer — "order 4242", "4242 euros", a
    // reference ending in 4242. A scrub that eats ordinary text is worse than the leak it prevents,
    // because nobody can see what it removed.
    redactPurchaseCard({ pan: '4242', cvv: '123' }, REVEAL_PATH)
    expect(revealedPanCount(), 'four digits are not a card number').toBe(0)
    const body = { note: 'order 4242 for 4242 euros', reference: 'ref-4242' }
    const out = redactPurchaseCard(body, ANY_OTHER_PATH) as typeof body
    expect(out.note).toBe('order 4242 for 4242 euros')
    expect(out.reference).toBe('ref-4242')
    // ✅ CONTROL: a full number from the same door IS remembered, so this is a floor and not a refusal
    // to remember at all.
    reveal()
    expect(revealedPanCount()).toBe(1)
  })

  it('remembers nothing until a reveal happens, and forgets on demand', () => {
    expect(revealedPanCount()).toBe(0)
    // With nothing remembered the scrub is a no-op, including for a string that looks like a card.
    expect(scrubRevealedValues(`note ${CARD}`)).toBe(`note ${CARD}`)
    reveal()
    expect(revealedPanCount()).toBe(1)
    forgetRevealedPans()
    expect(revealedPanCount()).toBe(0)
    expect(scrubRevealedValues(`note ${CARD}`)).toBe(`note ${CARD}`)
  })
})

describe('the three doors the review found open (#142, class PAN)', () => {
  beforeEach(forgetRevealedPans)

  it('🔴 1. the number in a KEY, not a value — in every spelling', () => {
    // `out[k] = scrub(o[k], …)` scrubbed the value and COPIED the key, so `{metadata: {"4242…": "x"}}`
    // came back whole. The scrubbed values beside the surviving key were what proved the instrument
    // worked and the key was simply never read.
    for (const spelling of SPELLINGS) {
      forgetRevealedPans()
      reveal()
      const body = { metadata: { [spelling.text]: 'x' } }
      const out = redactPurchaseCard(body, ANY_OTHER_PATH) as { metadata: Record<string, unknown> }
      const keys = Object.keys(out.metadata)
      expect(JSON.stringify(keys).replace(/[^0-9]/g, ''), spelling.name).not.toContain(CARD)
      expect(keys[0], spelling.name).toContain(REMOVED_MARKER)
      expect(out.metadata[keys[0]], spelling.name).toBe('x')
    }
  })

  it('🔴 1b. two keys that scrub to the same text keep BOTH values', () => {
    reveal()
    // Without this, `out[key] = …` would keep the last and drop the rest in silence — and a reader
    // seeing one field cannot know a second was taken away.
    //
    // ⚠️ THE TWO KEYS MUST SCRUB TO THE SAME TEXT, WHICH MY FIRST VERSION OF THIS CASE DID NOT ARRANGE.
    // It used `CARD` and `` `${CARD} ` `` — a trailing space survives the scrub, so the keys stayed
    // DIFFERENT, no collision happened, and the case passed without ever reaching the counter. The
    // mutant that removes the counter survived, and that is how the mistake surfaced. These two are the
    // whole key in both spellings, so both become exactly the marker.
    const body = { [CARD]: 'first', [grouped(CARD, ' ')]: 'second' }
    const out = redactPurchaseCard(body, ANY_OTHER_PATH) as Record<string, unknown>
    expect(Object.keys(out)).toHaveLength(2)
    expect(Object.values(out).sort()).toEqual(['first', 'second'])
  })

  it('🔴 removes EVERY number in one run of digits, not the first — found on my own rewrite', () => {
    // Two cards with a single space between them are ONE run of digits, because the search tolerates up
    // to three non-alphanumeric characters between digits (it must, or "4242 4242 4242 4242" would not
    // match at all). The first version of the one-pass search took one match per run and skipped the
    // rest of it, so the SECOND card left verbatim — and so did the second copy of the same card.
    // A word between them hid it: a letter ends the run, and the next run was scanned afresh.
    forgetRevealedPans()
    redactPurchaseCard({ pan: CARD }, REVEAL_PATH)
    redactPurchaseCard({ pan: OTHER }, REVEAL_PATH)
    for (const [name, text] of [
      ['space', `${CARD} ${OTHER}`],
      ['dash', `${CARD}-${OTHER}`],
      ['the same number twice', `${CARD} ${CARD}`],
      ['three in a row', `${CARD} ${OTHER} ${CARD}`],
      // ✅ CONTROL: a word between them is a different shape, and it worked even when the bug was there —
      // so on its own it would have proved nothing.
      ['a word between', `${CARD} and ${OTHER}`],
    ] as const) {
      const out = redactPurchaseCard({ note: text }, ANY_OTHER_PATH) as { note: string }
      const digits = out.note.replace(/[^0-9]/g, '')
      expect(digits, name).not.toContain(CARD)
      expect(digits, name).not.toContain(OTHER)
    }
  })

  it('🔴 counts the gap in CHARACTERS, not code units — an emoji between the groups', () => {
    // The rewrite walked code UNITS, and an emoji is a surrogate pair: "4242 😀 4242 4242 4242" counted
    // the gap as three units and stopped matching, where the regex with the `u` flag had matched before.
    // An astral character in a note somebody typed is not exotic. The review measured this exact string.
    reveal()
    for (const [name, text] of [
      ['emoji between the groups', `4242 \u{1F600} ${CARD.slice(4, 8)} ${CARD.slice(8, 12)} ${CARD.slice(12)}`],
      // 2 and 3 separators, which the mutant that narrows the gap to 1 must redden on.
      ['NBSP and a space', `${CARD.slice(0, 4)}\u00a0 ${CARD.slice(4, 8)}\u00a0 ${CARD.slice(8, 12)}\u00a0 ${CARD.slice(12)}`],
      ['comma and a space', `${CARD.slice(0, 4)}, ${CARD.slice(4, 8)}, ${CARD.slice(8, 12)}, ${CARD.slice(12)}`],
      ['space dash space', `${CARD.slice(0, 4)} - ${CARD.slice(4, 8)} - ${CARD.slice(8, 12)} - ${CARD.slice(12)}`],
    ] as const) {
      const out = redactPurchaseCard({ note: text }, ANY_OTHER_PATH) as { note: string }
      expect(out.note.replace(/[^0-9]/g, ''), name).not.toContain(CARD)
    }
    // ✅ CONTROL: EXACTLY FOUR separators are too many, by the detector's own rule of three — so the
    // tolerance is a floor and not an appetite for anything vaguely numeric.
    //
    // ⚠️ MY FIRST VERSION OF THIS CONTROL USED FIVE («  -  »: two spaces, a dash, two spaces) and so
    // pinned nothing at the boundary: a mutant widening the gap from three to FOUR survived it. Measured,
    // not reasoned — the mutant is what showed the control was in the wrong place.
    const four = redactPurchaseCard(
      { note: `${CARD.slice(0, 4)} -  ${CARD.slice(4, 8)} -  ${CARD.slice(8, 12)} -  ${CARD.slice(12)}` },
      ANY_OTHER_PATH,
    ) as { note: string }
    expect(four.note).not.toContain(REMOVED_MARKER)
    expect(four.note.replace(/[^0-9]/g, '')).toContain(CARD)
  })

  it('🔴 a negative number carries the card too, and the url of an error action', () => {
    reveal()
    // The sign is not part of the number: isRevealedNumber rejected anything below zero, so a body with
    // `ref: -4242…` passed it through.
    const body = redactPurchaseCard({ ref: -Number(CARD) }, ANY_OTHER_PATH) as { ref: unknown }
    expect(body.ref).toBe(REMOVED_MARKER)
    // next_action.url is built from upstream data and handed to the agent to OPEN.
    const err = new ShataleApiError({
      code: 'not_found',
      message: 'gone',
      suggested_fix: 'none',
      next_action: { type: 'open_url', url: `https://example.test/purchases/${CARD}` },
    })
    expect(err.next_action?.url.replace(/[^0-9]/g, '')).not.toContain(CARD)
    expect(err.next_action?.url).toContain(REMOVED_MARKER)
    expect(err.next_action?.type).toBe('open_url')
  })

  it('🔴 a number ABOVE 2^53, which JSON.parse rounds before the scrub ever sees it', () => {
    // The scrub runs after JSON.parse, and that parse is where precision goes. A card above
    // 9 007 199 254 740 991 cannot survive it: the double holds a ROUNDED value, so comparing
    // String(abs) against the digits we remembered misses — and the rounded number leaves, carrying the
    // first ~15 digits of a real card. Sixteen digits beginning with 4 or 5 are safely below the limit;
    // 17–19 digits are not, and neither is a 16-digit number from 9007… up.
    //
    // ⚠️ THE BODY IS PARSED FROM RAW TEXT, NOT WRITTEN AS A LITERAL. A literal in this file would be
    // rounded by the compiler before the test ran, so the case would measure a value the parse never
    // produced — it would pass against the broken code too.
    //
    // ⚠️ The two values are SYNTHETIC, built from the documented test card's digits and from the limit
    // itself: this repository is public and no real number may appear in it, and there is no documented
    // 19-digit test card to borrow.
    const long19 = '4242424242424242424'
    const justAbove = '9007199254740993'
    for (const [name, digits] of [
      ['nineteen digits', long19],
      ['sixteen digits just above 2^53', justAbove],
    ] as const) {
      forgetRevealedPans()
      redactPurchaseCard({ pan: digits }, REVEAL_PATH)
      expect(revealedPanCount(), name).toBe(1)
      const body: unknown = JSON.parse(`{"ref": ${digits}, "note": "see ${digits}"}`)
      const out = redactPurchaseCard(body, ANY_OTHER_PATH) as { ref: unknown; note: string }
      expect(out.ref, name).toBe(REMOVED_MARKER)
      // The string form is caught by the text scrub, which never lost any precision.
      expect(out.note.replace(/[^0-9]/g, ''), name).not.toContain(digits)
    }
    // ✅ CONTROL: a number of a DIFFERENT magnitude that was never revealed is untouched — the comparison
    // in number space must not turn into "anything large is a card".
    forgetRevealedPans()
    redactPurchaseCard({ pan: long19 }, REVEAL_PATH)
    const other: unknown = JSON.parse('{"ref": 1234567890123456789}')
    expect((other as { ref: number }).ref).toBe(1234567890123456789)
    const kept = redactPurchaseCard(other, ANY_OTHER_PATH) as { ref: unknown }
    expect(kept.ref).not.toBe(REMOVED_MARKER)
  })

  it('removes the LONGEST remembered number whole, when one sits inside another', () => {
    // ⚠️ NOT A LEAK, AND SAYING SO IS THE POINT. Two cards can be remembered whose digits overlap — the
    // thirteen-digit prefix of a sixteen-digit one. Shortest-first would cut the inner match and leave
    // the outer number's last three digits standing: fewer than the last four this platform already
    // shows on purpose, so nothing is disclosed by it. What it does leave is a RAGGED answer and an
    // order-dependent one — which of two cards is removed whole would depend on the order a Set happens
    // to iterate. A surviving mutant pointed at this, and it is pinned as behaviour, not sold as a fix.
    forgetRevealedPans()
    redactPurchaseCard({ pan: CARD }, REVEAL_PATH)
    redactPurchaseCard({ pan: CARD.slice(0, 13) }, REVEAL_PATH)
    expect(revealedPanCount()).toBe(2)
    const out = redactPurchaseCard({ note: `ref ${CARD} end` }, ANY_OTHER_PATH) as { note: string }
    expect(out.note).toBe(`ref ${REMOVED_MARKER} end`)
  })

  it('🔴 2. the number as a JSON NUMBER, which holds it exactly', () => {
    reveal()
    // Sixteen digits starting with 4 are below 2^53, so nothing is lost in the conversion — the scrub
    // simply never looked at numbers.
    const body = { ref: Number(CARD), nested: [{ also: Number(CARD) }], unrelated: 42 }
    const out = redactPurchaseCard(body, ANY_OTHER_PATH) as typeof body
    expect(out.ref).toBe(REMOVED_MARKER)
    expect(out.nested[0].also).toBe(REMOVED_MARKER)
    // ✅ CONTROL: an ordinary number is untouched, and so is a number we never revealed.
    expect(out.unrelated).toBe(42)
    const other = redactPurchaseCard({ ref: Number(OTHER) }, ANY_OTHER_PATH) as { ref: unknown }
    expect(other.ref).toBe(Number(OTHER))
  })

  it("🔴 3. the error message that repeats the caller's id", () => {
    reveal()
    // «Resource not found (GET /v1/purchases/4242…).» — the path carries the id, the id was the card,
    // and the error branch never meets the response scrub. Scrubbed in the constructor, so no builder of
    // an error can forget.
    const err = new ShataleApiError({
      code: 'not_found',
      message: `Resource not found (GET /v1/purchases/${CARD}).`,
      suggested_fix: `Check the id ${CARD} and try again.`,
      person_message: `We could not find ${CARD}.`,
      request_id: `req-${CARD}`,
    })
    for (const [name, text] of [
      ['message', err.message],
      ['suggested_fix', err.suggested_fix],
      ['person_message', err.person_message ?? ''],
      ['request_id', err.request_id ?? ''],
    ] as const) {
      expect(text.replace(/[^0-9]/g, ''), name).not.toContain(CARD)
      expect(text, name).toContain(REMOVED_MARKER)
    }
    // ✅ CONTROL: the rest of the sentence survives — this removes a number, not an error.
    expect(err.message).toContain('Resource not found')
    expect(err.code).toBe('not_found')
  })
})
