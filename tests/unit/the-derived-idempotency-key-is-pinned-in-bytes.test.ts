import { describe, it, expect } from 'vitest'
import { deriveIdempotencyKey, toPurchaseWireBody } from '../../src/client.js'

// The bytes of the derived idempotency key, pinned. A key that changes between versions turns a retry across an
// upgrade into a second purchase, so a change to them has to be a decision, made here, not a side effect.
//
// SHAT-9503 made one: the description left the key and the merchant is read as its host. The key is now
//   'mcp-' + sha256(JSON.stringify([publisher_user_id, agent_id, merchant host, amount_cents, currency]
//   + ['requires_shipping'] when it is true)).hex.slice(0, 32)
// The keys of 1.4.0 to 2.3.1 also hashed the raw merchant and the description: for the input below that was
// mcp-589911b42869a23817c88b9cb61d4d9b, and mcp-fda6d0d2aea58b13dde1c6ab3fb4a36c with shipping.
//
// SHAT-6291: requires_shipping joins the key only when it is true, so a call that does not ask for shipping derives
// the key it derives without the flag.
//
// The golden values are hard-coded on purpose: recomputing them with the code under test would agree with any
// mutation.
const INPUT = {
  publisher_user_id: 'usr_pin',
  agent_id: 'agt_pin',
  merchant: 'shop.example',
  amount: 49.99,
  currency: 'EUR',
  description: 'pinned purchase',
}
const GOLDEN = 'mcp-0ff72c46467d8b14538b7624f0dc7c6e'
const GOLDEN_WITH_SHIPPING = 'mcp-afdb979b7086191cddc8b7661936cdc2'
const GOLDEN_BEFORE_SHAT_9503 = 'mcp-589911b42869a23817c88b9cb61d4d9b'

describe('the derived idempotency key is pinned in bytes', () => {
  it('without requires_shipping, the key is the pinned key', () => {
    expect(deriveIdempotencyKey(INPUT, 4999)).toBe(GOLDEN)
    expect(toPurchaseWireBody(INPUT, true).idempotency_key).toBe(GOLDEN)
  })

  it('with requires_shipping: false, the key is still the pinned key', () => {
    const input = { ...INPUT, requires_shipping: false }
    expect(deriveIdempotencyKey(input, 4999)).toBe(GOLDEN)
    expect(toPurchaseWireBody(input, true).idempotency_key).toBe(GOLDEN)
  })

  it('with requires_shipping: true, the key differs (and is stable)', () => {
    const input = { ...INPUT, requires_shipping: true }
    expect(deriveIdempotencyKey(input, 4999)).not.toBe(GOLDEN)
    expect(deriveIdempotencyKey(input, 4999)).toBe(GOLDEN_WITH_SHIPPING)
  })

  it('a merchant written as a URL keys as its host', () => {
    expect(deriveIdempotencyKey({ ...INPUT, merchant: 'https://www.Shop.Example/cart' }, 4999)).toBe(GOLDEN)
  })

  it('the key is no longer the one that hashed the description', () => {
    expect(deriveIdempotencyKey(INPUT, 4999)).not.toBe(GOLDEN_BEFORE_SHAT_9503)
  })
})
