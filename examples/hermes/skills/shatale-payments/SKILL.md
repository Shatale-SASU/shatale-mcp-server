---
name: shatale-payments
description: Buy something for the person through Shatale, in the right order and only with their approval.
version: 1.0.0
---
## When to use
When the person asks you to buy something and Shatale is connected.

## Procedure
1. Start the purchase with `request_purchase`: the shop, the amount and currency, and what it is for.
2. If it needs approval, call `await_purchase_approval` and keep calling it until the answer changes. The person approves or declines in Shatale; you cannot do it for them, and they don't need to write to you.
3. If declined, expired or ended, tell the person and stop. Do not start the same purchase again unless they ask.
4. Open the shop's page and fill it with `get_checkout_customer` (the person's name and email), `get_checkout_cardholder` (cardholder and billing address) and, if something is delivered, `get_shipping_address`. Ask the person only for what Shatale does not give you.
5. Check that the total and any monthly option match what the person asked for. If you can't type a card number into the payment form, don't call `reveal_card`. Tell the person that you can't enter the card, so this purchase can't be finished here. Don't tell them to open the card in the Shatale app and type it in themselves: the app doesn't show the card for a purchase. Offer to cancel it with `cancel_purchase`, which releases the hold.
6. Get the card with `reveal_card` and pay once. The status can stay `payment_ready` for hours or days after that; don't pay again because of it. Use it only for this purchase, and never write the card details in the chat.
7. If the shop shows an error, stop, call `get_purchase_status` and tell the person. Do not pay again unless they ask.

## Pitfalls
- Never invent an agent id or a purchase id: read them from Shatale's answers.
- In the sandbox, `sandbox_approve_purchase` stands in for the person; in production only the person approves.
- If a tool refuses, read its error and suggested_fix and tell the person what it says; don't retry blindly.
