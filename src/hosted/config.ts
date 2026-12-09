import { createPrivateKey, X509Certificate } from 'node:crypto'
import { createSecureContext } from 'node:tls'

/**
 * What the HOSTED server needs before it may listen, and every reason it refuses to start.
 *
 * The hosted server is an OAuth RESOURCE SERVER for people: each
 * request carries the person's own token, issued by the Shatale authorization server, and this process
 * passes it to the Shatale API together with its own service identity. It holds no key of its own.
 *
 * ⚠️ EVERY REFUSAL NAMES THE VARIABLE AND NEVER THE VALUE. A URL can carry credentials in its userinfo, and
 * three of these variables ARE credentials (the service identity, the TLS key, the client key) — a start message that quotes
 * them would copy a secret into whatever collects this process's stderr.
 */

export interface HostedConfig {
  /** The public URL of this server — the protected resource (RFC 9728 `resource`). Exactly as given. */
  publicUrl: string
  /** Where this server's protected-resource metadata is served (RFC 9728 §3.1). */
  resourceMetadataUrl: string
  /** The Shatale authorization server's issuer, exactly as its own metadata names it. */
  authorizationServer: string
  /** This server's service identity towards the API. A secret. */
  serviceIdentity: string
  /** PEM certificate and key this process serves TLS with. Secrets. */
  tlsCert: string
  tlsKey: string
  /** PEM certificate and key this process presents to the API (mutual TLS at the API's load balancer). Secrets. */
  clientCert: string
  clientKey: string
  host: string
  port: number
}

export type HostedConfigResult = { ok: true; config: HostedConfig } | { ok: false; error: string }

/** The service identity is compared by the API; anything shorter than this is a placeholder, not a secret. */
export const MIN_SERVICE_IDENTITY_LENGTH = 32

const WELL_KNOWN_PRM = '/.well-known/oauth-protected-resource'

/**
 * RFC 9728 §3.1: the metadata of a resource with a path lives at `/.well-known/oauth-protected-resource`
 * inserted between the host and the path. The server serves the document there; the 401 names this URL.
 */
export function resourceMetadataUrlFor(publicUrl: URL): string {
  const path = publicUrl.pathname === '/' ? '' : publicUrl.pathname.replace(/\/$/, '')
  return `${publicUrl.origin}${WELL_KNOWN_PRM}${path}`
}

function httpsUrl(name: string, raw: string | undefined): { ok: true; url: URL } | { ok: false; error: string } {
  if (raw === undefined || raw.trim() === '') {
    return { ok: false, error: `${name} is required in hosted mode.` }
  }
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return { ok: false, error: `${name} is not a URL (${raw.length} characters).` }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: `${name} must start with https:// — the hosted server is reached only over TLS.` }
  }
  if (url.username || url.password || url.search || url.hash) {
    return { ok: false, error: `${name} must not carry user information, a query or a fragment.` }
  }
  return { ok: true, url }
}

/**
 * Where the hosted server listens when nobody says: the container port its load balancer's target group sends to
 * and health-checks (`GET /healthz` over HTTPS). Not the single-key HTTP transport's 3000 — a different server.
 */
export const HOSTED_DEFAULT_PORT = 9443

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return HOSTED_DEFAULT_PORT
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}

export function readHostedConfig(env: NodeJS.ProcessEnv): HostedConfigResult {
  // 🔴 NO MASTER KEY. With a publisher key present every request would be served under THAT key — the
  // single-key server, reachable by anybody on the internet.
  if ((env.SHATALE_API_KEY ?? '') !== '') {
    return {
      ok: false,
      error:
        'hosted mode refuses to start holding a publisher key: unset SHATALE_API_KEY. In hosted mode ' +
        "every request carries the person's own token, and a key held by this process would be a master key.",
    }
  }
  const transport = env.SHATALE_MCP_TRANSPORT?.trim()
  if (transport !== undefined && transport !== '' && transport !== 'http') {
    return { ok: false, error: 'hosted mode speaks HTTP only: unset SHATALE_MCP_TRANSPORT or set it to "http".' }
  }

  const pub = httpsUrl('SHATALE_MCP_PUBLIC_URL', env.SHATALE_MCP_PUBLIC_URL)
  if (!pub.ok) return pub
  const as = httpsUrl('SHATALE_MCP_AUTHORIZATION_SERVER', env.SHATALE_MCP_AUTHORIZATION_SERVER)
  if (!as.ok) return as

  const secret = env.SHATALE_MCP_SERVICE_IDENTITY ?? ''
  if (secret.length < MIN_SERVICE_IDENTITY_LENGTH || /\s/.test(secret)) {
    return {
      ok: false,
      error:
        `hosted mode needs its service identity: SHATALE_MCP_SERVICE_IDENTITY, at least ${MIN_SERVICE_IDENTITY_LENGTH} ` +
        'characters without spaces.',
    }
  }

  // 🔴 ITS OWN TLS, ALWAYS. The hop from the edge to this process is
  // TLS whatever the network is: «a private network» is a property of someone else's configuration, which no
  // guard here can check. So the process refuses to start rather than serve a Bearer in clear text.
  const cert = env.SHATALE_MCP_TLS_CERT ?? ''
  const key = env.SHATALE_MCP_TLS_KEY ?? ''
  if (!cert.includes('-----BEGIN') || !key.includes('-----BEGIN')) {
    return {
      ok: false,
      error:
        'hosted mode refuses to start without its own TLS certificate: set SHATALE_MCP_TLS_CERT and ' +
        'SHATALE_MCP_TLS_KEY to the PEM certificate and key. The edge reaches this process over HTTPS only.',
    }
  }
  try {
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' })
    if (!isAPair(cert, key)) throw new Error('not a pair')
  } catch {
    // The library's message can quote the material it failed to parse; it is not repeated.
    return { ok: false, error: 'SHATALE_MCP_TLS_CERT and SHATALE_MCP_TLS_KEY do not form a usable certificate and key.' }
  }

  // 🔴 ITS CLIENT CERTIFICATE, ALWAYS. The API is reached through a load balancer that verifies a client
  // certificate before any request gets through: without the pair this process would start, answer /healthz and
  // fail every tool call with `fetch failed`. A server that cannot do its one job refuses to start instead.
  const clientCert = env.SHATALE_MCP_CLIENT_CERT ?? ''
  const clientKey = env.SHATALE_MCP_CLIENT_KEY ?? ''
  if (!clientCert.includes('-----BEGIN') || !clientKey.includes('-----BEGIN')) {
    return {
      ok: false,
      error:
        'hosted mode refuses to start without its client certificate: set SHATALE_MCP_CLIENT_CERT and ' +
        'SHATALE_MCP_CLIENT_KEY to the PEM certificate and key it presents to the Shatale API (mutual TLS).',
    }
  }
  try {
    createSecureContext({ cert: clientCert, key: clientKey, minVersion: 'TLSv1.2' })
    if (!isAPair(clientCert, clientKey)) throw new Error('not a pair')
  } catch {
    return {
      ok: false,
      error: 'SHATALE_MCP_CLIENT_CERT and SHATALE_MCP_CLIENT_KEY do not form a usable certificate and key.',
    }
  }

  const port = parsePort(env.SHATALE_MCP_HTTP_PORT)
  if (port === undefined) {
    return { ok: false, error: 'SHATALE_MCP_HTTP_PORT is not a port number (1-65535).' }
  }
  return {
    ok: true,
    config: {
      // EXACTLY as given, not as URL() re-serialises it (which adds a slash to a bare origin): the client sends
      // this string back as RFC 8707 `resource`, and the API compares it with the resource it issues tokens for, byte for byte.
      publicUrl: env.SHATALE_MCP_PUBLIC_URL!.trim(),
      resourceMetadataUrl: resourceMetadataUrlFor(pub.url),
      authorizationServer: env.SHATALE_MCP_AUTHORIZATION_SERVER!.trim(),
      serviceIdentity: secret,
      tlsCert: cert,
      tlsKey: key,
      clientCert,
      clientKey,
      host: env.SHATALE_MCP_HTTP_HOST?.trim() || '127.0.0.1',
      port,
    },
  }
}

/**
 * Whether the key is the private half of the certificate. createSecureContext alone does not tell: given an RSA
 * certificate and an EC key (or the reverse) it puts the key in another slot and does not throw, and the process
 * would then present no certificate at all.
 */
function isAPair(certPem: string, keyPem: string): boolean {
  try {
    return new X509Certificate(certPem).checkPrivateKey(createPrivateKey(keyPem))
  } catch {
    return false
  }
}
