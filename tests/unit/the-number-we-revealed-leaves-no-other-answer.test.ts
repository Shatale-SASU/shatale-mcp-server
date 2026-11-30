import { describe, it, expect, beforeEach } from 'vitest'
import { redactPurchaseCard } from '../../src/redact.js'
import { forLog } from '../../src/log-value.js'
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
