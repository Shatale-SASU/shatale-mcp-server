/**
 * What the API said about the person's TOKEN, and how the hosted server says it to the client.
 *
 * The API is the only judge of a person's token. This
 * server never decides that a token is expired or lacks a scope; it RELAYS the API's answer as the HTTP status
 * of the MCP request, because that is where an MCP client's OAuth flow listens (RFC 6750 §3, RFC 9728 §5.1):
 *
 *   - API 401                                        → 401 `error="invalid_token"` + resource_metadata;
 *   - API 403 + `error="insufficient_scope", scope=` → 403 `error="insufficient_scope"`, the API's scope,
 *                                                      resource_metadata — the client re-authorizes for it.
 *
 * 🔴 THE 401 THIS SERVER WRITES NEVER CARRIES A SCOPE. A client takes the scope of a 401 challenge as the
 * scope to ask for (MCP spec; the Python SDK's scope selection reads it first), so a 401 naming the card
 * number would make EVERY client ask for it at sign-in. A further permission is asked for only by step-up, on
 * the one call that needs it, and only when the API says so: whether it may be granted is the API's to know.
 */
export type AuthChallenge = { kind: 'invalid_token' } | { kind: 'insufficient_scope'; scope: string }

/** RFC 6749 §3.3 scope-token characters, space separated; bounded so a header cannot carry a payload. */
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/
const MAX_SCOPE_LENGTH = 256

function paramOf(header: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, 'i').exec(header)
  return m ? m[1] : undefined
}

/** The challenge an API answer carries for the person's token, or undefined when it carries none. */
export function challengeFromApi(status: number, wwwAuthenticate: string | null | undefined): AuthChallenge | undefined {
  if (status === 401) return { kind: 'invalid_token' }
  if (status !== 403 || !wwwAuthenticate || !/^\s*Bearer\b/i.test(wwwAuthenticate)) return undefined
  if (paramOf(wwwAuthenticate, 'error') !== 'insufficient_scope') return undefined
  const scope = paramOf(wwwAuthenticate, 'scope')
  if (scope === undefined || scope.length > MAX_SCOPE_LENGTH || !SCOPE.test(scope)) return undefined
  return { kind: 'insufficient_scope', scope }
}

/** The 401 for a request that carries no token: where the metadata is, and nothing else (RFC 6750 §3.1). */
export function noTokenChallenge(resourceMetadataUrl: string): string {
  return `Bearer resource_metadata="${resourceMetadataUrl}"`
}

/** The header for a relayed challenge (or for a token this server will not relay). */
export function challengeHeader(c: AuthChallenge, resourceMetadataUrl: string): string {
  if (c.kind === 'invalid_token') {
    return `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`
  }
  return `Bearer error="insufficient_scope", scope="${c.scope}", resource_metadata="${resourceMetadataUrl}"`
}
