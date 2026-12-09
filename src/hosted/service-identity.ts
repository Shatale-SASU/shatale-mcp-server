/**
 * The hosted server's SERVICE IDENTITY towards the Shatale API, sent with every relayed request.
 *
 * A SEAM, because its form belongs to the infrastructure. The header is one half; the other is the client
 * certificate every connection to the API presents (client-certificate.ts). Both are sent, neither touches a tool.
 */
export interface ServiceIdentity {
  /** Headers every API request of the hosted server carries. Never logged. */
  headers(): Record<string, string>
}

export const SERVICE_IDENTITY_HEADER = 'X-Shatale-MCP-Identity'

export function headerSecretIdentity(secret: string): ServiceIdentity {
  const headers = Object.freeze({ [SERVICE_IDENTITY_HEADER]: secret })
  return { headers: () => ({ ...headers }) }
}
