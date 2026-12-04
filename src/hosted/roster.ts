import type { ShataleClient } from '../client.js'
import type { ToolDefinition, ToolHandler, ToolModule } from '../types.js'
import { textResult } from '../types.js'
import { createCatalogTools } from '../tools/catalog.js'
import { createCommonTools } from '../tools/common.js'
import { createPurchaseTools } from '../tools/purchase.js'
import { createCredentialTools } from '../tools/credentials.js'
import { createCheckoutTools } from '../tools/checkout.js'
import { createRevealTools } from '../tools/reveal.js'

/**
 * The tools of the HOSTED server, built for ONE request from ONE request's client.
 *
 * WHAT A PERSON'S AGENT GETS: the purchase, credential, checkout and reveal tools, the merchant catalog and the
 * MCC list. WHAT IT DOES NOT: the sandbox tools (a sandbox key's), and the guides (`explain_shatale`,
 * `list_capabilities`, `simulate_purchase_flow`, `generate_policy_template`) — their texts describe modes chosen
 * by a PUBLISHER's key and would tell a person's agent about keys it does not have. Whether the API lets a
 * given person's grant use a tool is the API's to decide, per call; this list only says what exists here.
 *
 * 🔴 THE PERSON AND THE AGENT ARE THE GRANT'S. A person's token was granted to exactly one agent of exactly one
 * person, and the API takes both from the grant. So `publisher_user_id` and
 * `agent_id` are not offered, and a call that sends them anyway is refused here — passing them on would let a
 * caller ask for somebody else, and dropping them silently would let it believe it had.
 */
export const GRANT_DECIDED_ARGUMENTS = ['publisher_user_id', 'agent_id'] as const

const HOSTED_COMMON_TOOLS = new Set(['list_mcc_codes'])

/** A copy of the definition without the grant-decided arguments (the original is shared and never mutated). */
export function withoutGrantDecidedArguments(def: ToolDefinition): ToolDefinition {
  const properties = { ...def.inputSchema.properties }
  for (const name of GRANT_DECIDED_ARGUMENTS) delete properties[name]
  const required = def.inputSchema.required?.filter(
    (n) => !(GRANT_DECIDED_ARGUMENTS as readonly string[]).includes(n),
  )
  return {
    ...def,
    inputSchema: { ...def.inputSchema, properties, ...(required ? { required } : {}) },
  }
}

const NAMED_BY_THE_GRANT =
  'This server takes the person and the agent from your Shatale sign-in, so publisher_user_id and agent_id ' +
  'are not accepted here. Call the tool again without them.'

function refusingGrantDecidedArguments(handler: ToolHandler): ToolHandler {
  return async (args, ctx) => {
    for (const name of GRANT_DECIDED_ARGUMENTS) {
      if (Object.prototype.hasOwnProperty.call(args, name)) return textResult(NAMED_BY_THE_GRANT, true)
    }
    return handler(args, ctx)
  }
}

export interface HostedRoster {
  tools: ToolDefinition[]
  handlers: Record<string, ToolHandler>
}

export function buildHostedRoster(client: ShataleClient): HostedRoster {
  const common = createCommonTools(client, {
    // Only list_mcc_codes is taken from this module, and it reads none of the mode fields below.
    isGuest: false,
    isSandbox: false,
    isLive: true,
    moneyEnabled: true,
    getToolNames: () => [],
  })
  const modules: ToolModule[] = [
    createCatalogTools(client),
    {
      tools: common.tools.filter((t) => HOSTED_COMMON_TOOLS.has(t.name)),
      handlers: Object.fromEntries(Object.entries(common.handlers).filter(([n]) => HOSTED_COMMON_TOOLS.has(n))),
    },
    createPurchaseTools(client, { isSandbox: false, hosted: true }),
    createCredentialTools(client, { hosted: true }),
    createCheckoutTools(client, { hosted: true }),
    createRevealTools(client, { hosted: true }),
  ]
  const tools: ToolDefinition[] = []
  const handlers: Record<string, ToolHandler> = {}
  for (const mod of modules) {
    for (const def of mod.tools) tools.push(withoutGrantDecidedArguments(def))
    for (const [name, handler] of Object.entries(mod.handlers)) {
      handlers[name] = refusingGrantDecidedArguments(handler)
    }
  }
  return { tools, handlers }
}
