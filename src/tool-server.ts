import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolContext, ToolDefinition, ToolHandler } from './types.js'
import { textResult } from './types.js'

/**
 * The list_tools and call_tool handlers of a server, in ONE place for both servers this package starts: the
 * single-key server (stdio and its HTTP transport, index.ts) and the hosted server (hosted/transport.ts). Two copies of the dispatch would be two places where the progress rule below can differ.
 */
export function registerToolHandlers(
  server: Server,
  tools: readonly ToolDefinition[],
  handlers: Readonly<Record<string, ToolHandler>>,
): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: [...tools] }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params
    const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined

    if (!handler) {
      return textResult(`Unknown tool: ${name}`, true)
    }

    // ⚠️ THE PROGRESS TOKEN IS THE CLIENT'S, AND ITS ABSENCE IS INFORMATION (SHAT-2802). A progress
    // notification resets the client's request timeout only if the client asked for progress and
    // enabled `resetTimeoutOnProgress` — both are the host's choice. When no token arrives there is
    // nobody to notify and the SDK's 60s default stands, so a waiting tool must finish inside it
    // rather than assume time it was never granted.
    const progressToken = request.params._meta?.progressToken
    const ctx: ToolContext = {
      hasProgressToken: progressToken !== undefined && progressToken !== null,
      reportProgress: async (message: string) => {
        if (progressToken === undefined || progressToken === null) return
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress: 0, message },
        })
      },
    }

    return handler(args ?? {}, ctx)
  })
}
