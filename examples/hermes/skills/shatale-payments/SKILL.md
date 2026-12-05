---
name: shatale-payments
description: Buy something for the person through Shatale, in the right order and only with their approval.
version: 1.0.0
---
## When to use
When the person asks you to buy something and Shatale is connected.

## Procedure
1. Start the purchase with `request_purchase`: the merchant, the amount and currency, and what it is for.
2. Wait for the person's answer with `await_purchase_approval`. The person approves or declines on a Shatale page; you cannot do it for them.
3. If approved, get the card details with `reveal_card` and pay on the merchant's page. Use them only for this purchase, and don't repeat the card number back in the chat.
4. If declined or expired, tell the person and stop. Do not start the same purchase again unless they ask.

## Pitfalls
- Never invent an agent id or a purchase id: read them from Shatale's answers.
- In the sandbox, `sandbox_approve_purchase` stands in for the person; in production only the person approves.
- If a tool refuses, read its error and suggested_fix and tell the person what it says; don't retry blindly.
