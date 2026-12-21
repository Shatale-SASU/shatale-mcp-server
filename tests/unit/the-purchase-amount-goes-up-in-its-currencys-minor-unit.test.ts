// SHAT-9284. A purchase amount goes up in its currency's minor unit, by the ISO 4217 exponent, not ×100 for every
// currency: JPY 5790 had gone up as 579000 (a hundred times the price), BHD 1.234 as 123.
//
// Three halves, each held here:
//   1. the figure on the wire (toPurchaseWireBody) for 0-, 2- and 3-decimal currencies;
//   2. request_purchase refuses, BEFORE anything is sent, an amount with more decimals than its currency has and an
//      amount above the API's bound of 100,000,000 minor units;
//   3. for every two-decimal currency the derived idempotency key is byte-identical to the one the ×100 rule gave, so
//      a retry of a purchase begun before the release still de-duplicates.
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { toPurchaseWireBody, deriveIdempotencyKey } from '../../src/client.js'
import { toMinorUnits, minorUnitExponent } from '../../src/minor-unit.js'
import type { PurchaseInput } from '../../src/types.js'
import { McpTestClient } from '../harness/mcpClient'
import { MockUpstream } from '../harness/mockUpstream'

const base: PurchaseInput = {
  publisher_user_id: 'usr_9284',
  agent_id: 'agt_9284',
  merchant: 'shop.example',
  amount: 1,
  currency: 'EUR',
  description: 'minor unit pin',
}
const wire = (amount: number, currency: string) =>
  toPurchaseWireBody({ ...base, amount, currency, idempotency_key: 'k' }, false).amount_cents

describe('the figure on the wire is in the currency\'s minor unit', () => {
  test.each([
    [5790, 'JPY', 5790],
    [15000, 'KRW', 15000],
    [1.234, 'BHD', 1234],
    [0.5, 'KWD', 500],
    [12.34, 'EUR', 1234],
    [49.99, 'USD', 4999],
    [0.1 + 0.2, 'EUR', 30], // 0.30000000000000004: floating noise, not a third decimal
    [5790, 'jpy', 5790],
    [5790, ' JPY ', 5790],
    [2.5, 'IQD', 2500], // ISO says 3; CLDR's display precision says 0
    [1.2345, 'CLF', 12345],
  ])('%s %s → %s', (amount, currency, minor) => {
    expect(wire(amount, currency)).toBe(minor)
  })

  test('the table is the API\'s set: 71 codes, 26 of them not two decimals', () => {
    const notTwo = ['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV',
      'XAF', 'XOF', 'XPF', 'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND', 'CLF', 'UYW']
    const two = ['EUR', 'USD', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'TRY', 'CAD', 'AUD',
      'NZD', 'SGD', 'HKD', 'MXN', 'BRL', 'ARS', 'COP', 'PEN', 'INR', 'THB', 'MYR', 'IDR', 'PHP', 'TWD', 'ZAR', 'AED',
      'SAR', 'ILS', 'EGP', 'NGN', 'KES', 'GHS', 'MAD', 'CNY', 'RUB', 'UAH', 'QAR', 'LKR', 'PKR', 'BDT']
    expect(notTwo.length + two.length).toBe(71)
    for (const c of notTwo) expect(minorUnitExponent(c), c).not.toBe(2)
    for (const c of two) expect(minorUnitExponent(c), c).toBe(2)
  })

  test.each(['ABC', 'EURO', '', 'XXX', 'XTS', 'XAU', 'KZT', 'constructor', 'toString'])(
    'a code whose minor unit is not known (%j) is refused, never read as two decimals',
    (currency) => {
      expect(minorUnitExponent(currency)).toBeUndefined()
      expect(toMinorUnits(10, currency).ok).toBe(false)
      expect(() => wire(10, currency)).toThrow()
    },
  )

  test.each([
    [1.5, 'JPY'],
    [5790.5, 'JPY'],
    [1.005, 'EUR'],
    [1.2345, 'BHD'],
  ])('%s %s has more decimals than the currency: refused, not rounded', (amount, currency) => {
    expect(toMinorUnits(amount, currency).ok).toBe(false)
    expect(() => wire(amount, currency)).toThrow()
  })
})

describe('the derived key of a two-decimal purchase keeps the bytes of the ×100 rule', () => {
  // Hard-coded, computed with the ×100 figure outside the code under test:
  //   'mcp-' + sha256(JSON.stringify([publisher_user_id, agent_id, merchant host, Math.round(amount * 100),
  //   currency])).hex.slice(0, 32)
  // SHAT-9503 took the description out of the key, so these are the values of that formula; the figure in them is
  // still the ×100 one, which is what this block pins.
  test.each([
    [12.34, 'EUR', 'mcp-d8478ec38580e1efad8fe8b0dad6e1b5'],
    [49.99, 'USD', 'mcp-9a45c4fddee06ff7664527cc5b53fbc6'],
    [0.3, 'GBP', 'mcp-919b2be1cf15f8952960c7952b6da11d'],
    [1_000_000, 'EUR', 'mcp-b41d7573414feec6a5475cab556cd58e'],
  ])('%s %s', (amount, currency, golden) => {
    expect(toPurchaseWireBody({ ...base, amount, currency }, true).idempotency_key).toBe(golden)
  })

  test('for every whole-cent amount up to 2,000.00 and a sweep up to 1,000,000.00 the figure is the old one', () => {
    const oldKey = (amount: number) =>
      'mcp-' +
      createHash('sha256')
        .update(JSON.stringify([base.publisher_user_id, base.agent_id, base.merchant, Math.round(amount * 100), 'EUR']))
        .digest('hex')
        .slice(0, 32)
    const amounts: number[] = []
    for (let c = 1; c <= 200_000; c++) amounts.push(c / 100)
    for (let c = 200_000; c <= 100_000_000; c += 9_973) amounts.push(c / 100)
    let differing = 0
    for (const a of amounts) if (wire(a, 'EUR') !== Math.round(a * 100)) differing++
    expect(differing).toBe(0)
    // and the key itself, on a sample (hashing every amount is slow and adds nothing past the figure)
    for (const a of amounts.filter((_, i) => i % 997 === 0)) {
      expect(toPurchaseWireBody({ ...base, amount: a }, true).idempotency_key).toBe(oldKey(a))
    }
  })

  test('a zero- or three-decimal purchase derives its key from the true figure (the old key was of a wrong one)', () => {
    expect(toPurchaseWireBody({ ...base, amount: 5790, currency: 'JPY' }, true).idempotency_key).toBe(
      deriveIdempotencyKey({ ...base, amount: 5790, currency: 'JPY' }, 5790),
    )
    expect(toPurchaseWireBody({ ...base, amount: 5790, currency: 'JPY' }, true).idempotency_key).not.toBe(
      'mcp-a27c13794cea1e66c7d45ae5ef442a2e', // the key of 579000 under the ×100 rule
    )
  })
})

describe('request_purchase refuses before anything is sent', () => {
  let mock: MockUpstream
  let client: McpTestClient

  beforeAll(async () => {
    mock = await MockUpstream.start()
    client = new McpTestClient({ SHATALE_API_KEY: 'sk_sandbox_mock', SHATALE_API_URL: mock.url }, 'rp-minor-unit')
    await client.initialize()
  })

  afterAll(async () => {
    client.close()
    await mock.close()
  })

  const call = (amount: number, currency: string) =>
    client.callTool('request_purchase', {
      publisher_user_id: 'usr_9284',
      agent_id: 'agt_9284',
      merchant: 'shop.example',
      amount,
      currency,
      description: 'minor unit probe',
    })

  // The words, byte for byte: an agent reads them, and a copy of a rule here would agree with a wrong one.
  test.each([
    [1.5, 'JPY', 'amount has too many decimal places: JPY amounts have at most 0 (e.g. 1234)'],
    [1.005, 'EUR', 'amount has too many decimal places: EUR amounts have at most 2 (e.g. 84.31)'],
    [1.2345, 'BHD', 'amount has too many decimal places: BHD amounts have at most 3 (e.g. 1.234)'],
    [1.5, 'jpy', 'amount has too many decimal places: JPY amounts have at most 0 (e.g. 1234)'],
    [1.23456, 'CLF', 'amount has too many decimal places: CLF amounts have at most 4 (e.g. 1.2345)'],
    // The bound is 10,000,000 minor units: exactly the 100,000 EUR it always was, not the API's own 100,000,000.
    [100_000.01, 'EUR', 'amount exceeds maximum (100,000 EUR)'],
    [10_000_001, 'JPY', 'amount exceeds maximum (10,000,000 JPY)'],
    [10_000.001, 'BHD', 'amount exceeds maximum (10,000 BHD)'],
    [1_000_000, 'EUR', 'amount exceeds maximum (100,000 EUR)'],
  ])('%s %s is refused and nothing reaches the API', async (amount, currency, says) => {
    mock.requests.length = 0
    const res = await call(amount, currency)
    const text = res.content[0].text as string
    expect(res.isError, text).toBe(true)
    expect(text).toBe(`Invalid input: amount: ${says}`)
    expect(mock.requests, 'a request reached the API').toHaveLength(0)
  })

  test.each([
    ['ABC', 'ABC'],
    ['XTS', 'XTS'],
    ['XXX', 'XXX'],
    ['XAU', 'XAU'],
    ['KZT', 'KZT'],
    ['abc', 'ABC'],
  ])('three letters %j naming no currency we know are refused by name, and nothing reaches the API', async (currency, named) => {
    mock.requests.length = 0
    const res = await call(10, currency)
    const text = res.content[0].text as string
    expect(res.isError, text).toBe(true)
    expect(text).toBe(`Invalid input: currency: ${named} is not a currency Shatale can pay in`)
    expect(mock.requests, 'a request reached the API').toHaveLength(0)
  })

  test.each(['EURO', '', '123', 'E1R', ' JPY'])(
    '%j is not three letters: the old sentence, and nothing reaches the API',
    async (currency) => {
      mock.requests.length = 0
      const res = await call(10, currency)
      const text = res.content[0].text as string
      expect(res.isError, text).toBe(true)
      expect(text).toBe('Invalid input: currency: currency must be a 3-letter ISO code')
      expect(mock.requests, 'a request reached the API').toHaveLength(0)
    },
  )

  test.each([
    [100_000, 'EUR', 10_000_000],
    [10_000_000, 'JPY', 10_000_000],
    [10_000, 'BHD', 10_000_000],
    [5790, 'jpy', 5790],
    [1.234, 'BHD', 1234],
  ])('%s %s goes up as %s (control: the bound lets the bound through)', async (amount, currency, minor) => {
    mock.requests.length = 0
    const res = await call(amount, currency)
    expect(res.isError, JSON.stringify(res)).toBeFalsy()
    expect(mock.requests.length, 'control: an accepted amount does reach the API').toBeGreaterThan(0)
    const sent = mock.lastRequest('POST', '/v1/purchases')
    expect(sent).toBeDefined()
    expect((sent!.body as Record<string, unknown>).amount_cents).toBe(minor)
  })
})
