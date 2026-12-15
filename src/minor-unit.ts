/**
 * SHAT-9284. A purchase amount goes up in its currency's MINOR unit, by the ISO 4217 exponent of that currency.
 *
 * Until 2.3.0 the amount was multiplied by 100 whatever the currency, while the API reads `amount_cents` by the
 * currency's exponent: JPY 5790 went up as 579000 (a hundred times the price) and BHD 1.234 as 123.
 *
 * ⚠️ EVERY CODE THIS SERVER ACCEPTS IS NAMED HERE WITH ITS EXPONENT, TWO INCLUDED, AND A CODE THAT IS NOT NAMED IS
 * REFUSED. A code whose minor unit is unknown is not read as two decimals: a guessed exponent is a figure off by a
 * power of ten with nothing to show it. The set is the API's own (its ISO 4217 exponent table: the codes whose
 * exponent is not 2, and the two-decimal codes it knows), so a code is known here exactly when it is known there.
 * XXX, XTS and the metals are in neither; the API refuses them too, so they are refused before anything is sent.
 *
 * ⚠️ AN EXPLICIT TABLE, NOT Intl. `Intl.NumberFormat(...).resolvedOptions().maximumFractionDigits` is the CLDR
 * DISPLAY precision, which is not the ISO 4217 minor unit: IQD is 3 in ISO and 0 in CLDR.
 */
const ISO_4217_EXPONENTS: Readonly<Record<string, number>> = Object.freeze({
  // Zero-decimal.
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0,
  KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0,
  XAF: 0, XOF: 0, XPF: 0,
  // Three-decimal.
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  // Four-decimal.
  CLF: 4, UYW: 4,
  // Two-decimal.
  EUR: 2, USD: 2, GBP: 2, CHF: 2, SEK: 2, NOK: 2, DKK: 2,
  PLN: 2, CZK: 2, HUF: 2, RON: 2, BGN: 2, TRY: 2,
  CAD: 2, AUD: 2, NZD: 2, SGD: 2, HKD: 2, MXN: 2, BRL: 2,
  ARS: 2, COP: 2, PEN: 2, INR: 2, THB: 2, MYR: 2,
  IDR: 2, PHP: 2, TWD: 2, ZAR: 2, AED: 2,
  SAR: 2, ILS: 2, EGP: 2, NGN: 2, KES: 2, GHS: 2, MAD: 2,
  CNY: 2, RUB: 2, UAH: 2, QAR: 2, LKR: 2, PKR: 2, BDT: 2,
})

/**
 * The upper bound of a purchase, in minor units of its currency: 10,000,000, which is exactly the 100,000 EUR this
 * server has always taken, now held in the same minor units for every currency (100,000 EUR, 10,000,000 JPY,
 * 10,000 BHD). ⚠️ NOT THE API'S OWN BOUND (100,000,000): taking that would raise this server's limit tenfold, a
 * change to a money rule that nobody decided.
 */
export const MAX_PURCHASE_AMOUNT_MINOR = 10_000_000

/** The code as the table reads it: " jpy" is JPY. */
export function normaliseCurrency(currency: string): string {
  return String(currency).trim().toUpperCase()
}

/** The number of decimals of the currency's minor unit (0, 2, 3 or 4); undefined for a code that is not known. */
export function minorUnitExponent(currency: string): number | undefined {
  const code = normaliseCurrency(currency)
  return Object.prototype.hasOwnProperty.call(ISO_4217_EXPONENTS, code) ? ISO_4217_EXPONENTS[code] : undefined
}

/**
 * The amount with floating noise taken off: 12 significant digits, the way the API's sibling code reads a decimal
 * that arrived as a float. 0.1 + 0.2 is 0.3 here; 1.005 stays 1.005.
 */
function withoutFloatNoise(amount: number): number {
  return Number(amount.toPrecision(12))
}

/**
 * How many decimals the amount carries, read on its DECIMAL STRING (after the noise is taken off), never on a float
 * product: 1.005 × 100 is 100.49999999999999, which says nothing reliable about the third decimal.
 */
export function decimalPlaces(amount: number): number {
  const s = String(withoutFloatNoise(amount))
  const m = /^-?(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(s)
  if (!m) return Number.POSITIVE_INFINITY
  const fraction = m[2] ? m[2].length : 0
  const exp = m[3] ? Number(m[3]) : 0
  return Math.max(0, fraction - exp)
}

export type MinorUnitResult =
  | { ok: true; minor: number; exponent: number }
  | { ok: false; reason: 'unknown_currency' }
  | { ok: false; reason: 'not_finite' | 'too_many_decimals'; exponent: number }

/**
 * The amount in the currency's minor unit. Refuses a currency whose minor unit is not known, and refuses, rather than
 * rounds, an amount with more decimals than the currency has (JPY 1.5, EUR 1.005, BHD 1.2345): which of the
 * neighbouring prices was meant is not ours to guess.
 */
export function toMinorUnits(amount: number, currency: string): MinorUnitResult {
  const exponent = minorUnitExponent(currency)
  if (exponent === undefined) return { ok: false, reason: 'unknown_currency' }
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return { ok: false, reason: 'not_finite', exponent }
  if (decimalPlaces(amount) > exponent) return { ok: false, reason: 'too_many_decimals', exponent }
  // At most `exponent` decimals are present, so the product is within float noise of an integer and the rounding
  // only removes that noise.
  const minor = Math.round(withoutFloatNoise(amount) * 10 ** exponent)
  return { ok: true, minor, exponent }
}

/** The bound in major units of a currency of this exponent, for the sentence that names it: 100000 EUR, 10000000 JPY. */
export function maxPurchaseAmountMajor(exponent: number): number {
  return MAX_PURCHASE_AMOUNT_MINOR / 10 ** exponent
}
