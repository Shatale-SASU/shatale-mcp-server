/**
 * The hosted server's SERVICE IDENTITY towards the Shatale API, sent with every relayed request.
 *
 * A SEAM, because its form belongs to the infrastructure: a secret in a header today, a client certificate
 * later, behind the same interface and without touching a tool.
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
