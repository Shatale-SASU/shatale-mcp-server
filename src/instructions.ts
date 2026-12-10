/**
 * SHAT-9099. What this server tells the agent when it connects — `instructions` in the answer to `initialize` — in
 * the product's words, byte for byte: the order of a purchase, and that the person answers in
 * Shatale, not to the agent.
 *
 * ⚠️ GIVEN ONLY WHERE EVERY TOOL IT NAMES IS SERVED. A model told to call a tool that is not there does not fail, it
 * improvises — the reason prompts are filtered by mode in index.ts. Guest mode and a live key without the money
 * switch serve none of the purchase tools, so they get no instructions; the hosted server and a sandbox or live
 * key with money serve them all.
 */
export const PURCHASE_INSTRUCTIONS =
  'Use Shatale to buy things for the person. Order: 1) request_purchase with the shop, the amount, the currency and ' +
  'what it is for. 2) If it needs approval, call await_purchase_approval and keep calling it until the answer ' +
  "changes. The person answers in Shatale, so don't ask them to write to you. 3) Fill the shop's form with " +
  'get_checkout_customer (name and email of the person), get_checkout_cardholder (cardholder and billing address) ' +
  "and, if something is delivered, get_shipping_address. Don't ask the person for what Shatale gives you. 4) Check " +
  'that the total and any monthly option match what the person asked for. 5) reveal_card, then pay once. After that the ' +
  "status can stay payment_ready until the shop collects the money: don't pay again. Never write the card details " +
  "in a message. 6) If the shop shows an error, stop, call get_purchase_status and tell the " +
  "person. Don't pay again or start a new purchase unless they ask."

/** Every tool PURCHASE_INSTRUCTIONS names. A test holds this list to the text, so neither can drift alone. */
export const TOOLS_THE_INSTRUCTIONS_NAME = [
  'request_purchase',
  'await_purchase_approval',
  'get_checkout_customer',
  'get_checkout_cardholder',
  'get_shipping_address',
  'reveal_card',
  'get_purchase_status',
] as const

/** The instructions for a server that serves these tools, or undefined when one of the tools they name is absent. */
export function instructionsFor(toolNames: Iterable<string>): string | undefined {
  const served = new Set(toolNames)
  return TOOLS_THE_INSTRUCTIONS_NAME.every((name) => served.has(name)) ? PURCHASE_INSTRUCTIONS : undefined
}
