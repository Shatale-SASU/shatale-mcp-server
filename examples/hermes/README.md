# Shatale in Hermes Agent — a buying agent in the sandbox

This example connects Hermes Agent to Shatale's MCP server and walks one purchase from start to finish in the sandbox. No real money moves, and no real person is involved: the buyer is a test user that Hermes creates for you.

It works only with a sandbox key (`sk_sandbox_…`). The server refuses to start with a live key unless the environment explicitly declares live operation, and this example never does — so it cannot reach live payments.

## 1. Add the server to Hermes

In `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  shatale:
    command: "npx"
    args: ["-y", "shatale-mcp-server"]
    env:
      SHATALE_API_KEY: "sk_sandbox_your_key_here"
```

Then run `/reload mcp` in a Hermes chat (Hermes Agent v1.0.0 renamed it: typing `/reload-mcp` answers "`/reload-mcp` is now `/reload mcp`"). The `command`, `args` and `env` fields follow the Hermes MCP guide: https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp

Note: the guide documents `${VAR}` placeholders in `command`, `args`, `url` and `headers`, not in `env`; we have not confirmed that `env` resolves them, so this example writes the key in place. Keep this file private.

## Pin the version

Use a fixed version instead of the latest, so an update never changes your agent's tools without you knowing:

```yaml
    args: ["-y", "shatale-mcp-server@<version>"]
```

## Trust

Shatale's tools can start purchases and reveal a payment card, so give the server the lowest trust:

```yaml
    trust: untrusted
```

Hermes documents two trust levels, `untrusted` and `full`: https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp#tool-costs-and-spend-limits. Use `untrusted` for Shatale.

With `untrusted`, Hermes runs the tools marked read-only without asking — reference tools such as `explain_shatale`, `list_capabilities` and `search_merchants` — and asks you before every other Shatale tool. Some of those only read, but their answers can carry links or card details, so we leave that check to you.

## Give the wait for approval room

`await_purchase_approval` waits for the person's answer. When the client asks for progress, as Hermes does, it waits up to five minutes and then returns `still_waiting`, so the agent can wait again. Hermes ends any MCP call after 300 seconds by default, which is just before that answer arrives: the call fails with `TimeoutError` instead. Give the Shatale server a longer timeout:

```yaml
    timeout: 360
```

You don't need this when Hermes connects to https://mcp.shatale.com: there each call answers within a minute.

## The shatale-payments skill

`skills/shatale-payments/SKILL.md` teaches Hermes the order of a purchase. Install it with:

```bash
hermes skills install Shatale-SASU/shatale-mcp-server/examples/hermes/skills/shatale-payments
```

Hermes skills guide: https://hermes-agent.nousresearch.com/docs/user-guide/features/skills#4-direct-github-skills-github

## Card details

Shatale's card details are only for the shop's payment form. If Hermes ever writes them in the chat, write to support@shatale.com.

## 2. Ask Hermes to make a purchase

Ask, for example: "Create a test agent and a test buyer in the Shatale sandbox, then buy a 20 EUR item at example.com and show me the result."

Hermes will:
1. create a test agent with `sandbox_create_agent`;
2. create a test buyer with `sandbox_create_user` — use test data only, such as `buyer@example.com`;
3. start the purchase with `request_purchase`;
4. approve it with `sandbox_approve_purchase`.

## About step 4

`sandbox_approve_purchase` simulates the person's approval so the sandbox can finish the flow. In production, only the person can approve a purchase, on a Shatale page — no agent and no tool can do it for them.
