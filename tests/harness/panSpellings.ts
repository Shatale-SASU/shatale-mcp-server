/**
 * The card number the HOSTED canary plants, in every spelling it plants it, and the one way it
 * looks for it.
 *
 * ⚠️ TEST NUMBERS ONLY: this repository is PUBLIC. 4242… is the documented test card; no other number may appear
 * here, in its commits or in its pull requests (the rule tests/unit/the-number-we-revealed-leaves-no-other-answer
 * .test.ts states for its own spellings, which the first ten below repeat).
 *
 * The forms: the ten spellings of the stdio canary; separated forms — groups of two and three, letters between
 * groups; and the number split across TWO PATH SEGMENTS of eight digits, which a rule applied per segment would
 * let through.
 */
export const CARD = '4242424242424242'

const grouped = (pan: string, size: number, sep: string) =>
  pan.replace(new RegExp(`(\\d{${size}})(?=\\d)`, 'g'), `$1${sep}`)
const fullwidth = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)))

export const SPELLINGS: ReadonlyArray<{ name: string; text: string }> = [
  { name: 'solid', text: CARD },
  { name: 'groups of four, space', text: grouped(CARD, 4, ' ') },
  { name: 'groups of four, dash', text: grouped(CARD, 4, '-') },
  { name: 'groups of four, dots', text: grouped(CARD, 4, '.') },
  { name: 'groups of four, NBSP', text: grouped(CARD, 4, ' ') },
  { name: 'groups of four, narrow NBSP', text: grouped(CARD, 4, ' ') },
  { name: 'groups of four, slash', text: grouped(CARD, 4, '/') },
  { name: 'fullwidth digits', text: fullwidth(CARD) },
  { name: 'fullwidth digits, groups of four, space', text: fullwidth(grouped(CARD, 4, ' ')) },
  { name: 'groups of four, NBSP written as \\u00a0', text: grouped(CARD, 4, '\\u00a0') },
  { name: 'groups of two', text: grouped(CARD, 2, ' ') },
  { name: 'groups of three', text: grouped(CARD, 3, '-') },
  { name: 'letters between groups', text: '4242a4242b4242c4242' },
  { name: 'split across two path segments', text: `${CARD.slice(0, 8)}/${CARD.slice(8)}` },
]

/**
 * Whether `text` carries the card number in ANY of the planted forms. Escapes are undone first (`\uXXXX`, as a
 * JSON body writes a non-breaking space), then the compatibility forms (fullwidth digits), then everything that
 * is not a digit is dropped — so a separator, a letter or a slash cannot hide the number from this check the way
 * it would hide it from a search for the plain string. Per line, so digits of two unrelated lines never join.
 */
export function carriesTheCard(text: string): boolean {
  const unescaped = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
  return unescaped
    .normalize('NFKC')
    .split(/\r?\n/)
    .some((line) => line.replace(/[^0-9]/g, '').includes(CARD))
}
