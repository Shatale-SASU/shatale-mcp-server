import { randomUUID } from 'node:crypto'
import { createServer as createHttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ShataleClient } from '../client.js'
import { VERSION } from '../version.js'
import { registerToolHandlers } from '../tool-server.js'
import { instructionsFor } from '../instructions.js'
import { buildHostedRoster, type HostedRoster } from './roster.js'
import { challengeHeader, noTokenChallenge, type AuthChallenge } from './challenge.js'
import type { ServiceIdentity } from './service-identity.js'

/**
 * THE HOSTED SERVER: an OAuth RESOURCE SERVER for people.
 *
 * What each request gets, in order:
 *
 *   GET /healthz                                 → 200, no token (the load balancer's health check);
 *   GET /.well-known/oauth-protected-resource…   → the protected-resource metadata (RFC 9728);
 *   no token                                     → 401 `Bearer resource_metadata="…"` (RFC 9728 §5.1);
 *   a token that is not a person's (`sp_at_`)    → 401 `error="invalid_token"`;
 *   anything but POST                            → 405: stateless, no event stream, no session to end;
 *   POST                                         → one MCP exchange, answered as JSON, with a client, a tool
 *                                                  roster and a server built for THIS request.
 *
 * 🔴 NOTHING A CALLER SENT IS WRITTEN. No argument, no result, no token, no path, no error message reaches
 * stdout or stderr from here: a failed request is ONE line — the error's class and this request's id. The id is
 * also the response's `x-request-id` and is sent to the API (`X-Request-Id`), so the three records meet.
 *
 * 🔴 THE API JUDGES THE TOKEN, THIS SERVER RELAYS. Nothing here decides that a token is good: it is
 * passed on with this server's service identity, and what the API says about it — 401, or 403 with
 * `insufficient_scope` — becomes the HTTP status of the MCP request (challenge.ts), where the client's OAuth
 * flow is listening. This server never writes a scope of its own into a 401.
 */

/**
 * The scopes a client asks for to use this resource — the protected-resource metadata's `scopes_supported`.
 *
 * 🔴 THE SAME FOUR WORDS THE AUTHORIZATION SERVER GRANTS, AND NOTHING THIS SERVER DECIDES. They are the API's
 * `scopes_supported` (shatale-api internal/personoauth GrantableScopes, served at
 * /.well-known/oauth-authorization-server), copied in its order; the API still decides what a grant gets — a client
 * that may not be granted the card number is narrowed there to the scopes without money, whatever it asked. No
 * word here names the card number. A word the API does not know would make /oauth/authorize refuse every sign-in
 * (`invalid_scope`), so this list changes only in the release that changes the API's — never ahead of it.
 */
export const RESOURCE_SCOPES = ['purchases:write', 'agents:read', 'credentials:write', 'agent_subscriptions:read'] as const

export const PERSON_TOKEN_PREFIX = 'sp_at_'
const MAX_TOKEN_LENGTH = 512
/** One MCP request; a larger body is refused before it is parsed. */
export const MAX_BODY_BYTES = 1 << 20
const WELL_KNOWN_PRM = '/.well-known/oauth-protected-resource'

export interface HostedDeps {
  /** The protected resource (RFC 9728 `resource`) — the public URL, exactly as the API names it. */
  publicUrl: string
  resourceMetadataUrl: string
  /** The authorization server's issuer, exactly as its metadata names it. */
  authorizationServer: string
  /** The Shatale API this server relays to. */
  apiBase: string
  identity: ServiceIdentity
  /**
   * The fetch every request to the API goes through: it presents this server's client certificate
   * (client-certificate.ts). Required, so no caller can build a handler that relays without it.
   */
  apiFetch: typeof fetch
  /** The roster for one request's client. Replaceable only so a test can make one request fail. */
  buildRoster?: (client: ShataleClient) => HostedRoster
  /** Where the one line of a failed request goes. */
  log?: (line: string) => void
}

/** A person's token as this server relays it: the prefix, printable, bounded. Its validity is the API's. */
export function isPersonToken(token: string): boolean {
  return token.startsWith(PERSON_TOKEN_PREFIX) && token.length <= MAX_TOKEN_LENGTH && /^[\x21-\x7E]+$/.test(token)
}

function bearerOf(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (raw === undefined) return undefined
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(raw)
  return m ? m[1] : ''
}

/** The error's class, for the log line — never its message, which may carry what the caller sent. */
export function errorClass(err: unknown): string {
  const name = err instanceof Error ? err.constructor?.name ?? err.name : typeof err
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'Error'
}

function pathOf(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'https://mcp.invalid').pathname
  } catch {
    return '/'
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(text)
}

/** The body of one request, or 'too_large'. Collected whole: the MCP exchange is one JSON value. */
function readBody(req: IncomingMessage): Promise<Buffer | 'too_large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    req.on('data', (c: Buffer) => {
      if (done) return
      size += c.length
      if (size > MAX_BODY_BYTES) {
        done = true
        resolve('too_large')
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!done) {
        done = true
        resolve(Buffer.concat(chunks))
      }
    })
    req.on('error', (err) => {
      if (!done) {
        done = true
        reject(err)
      }
    })
  })
}

/**
 * Make the API's verdict on the token the HTTP status of this exchange. With JSON responses the SDK writes the
 * whole answer after the tool has run, so a challenge recorded during the call is known before the first byte:
 * the status line and the body are then the challenge's, and the tool's own refusal is not sent.
 */
function relayChallenge(res: ServerResponse, challengeOf: () => AuthChallenge | undefined, resourceMetadataUrl: string): void {
  const r = res as unknown as {
    writeHead: (...a: unknown[]) => unknown
    write: (...a: unknown[]) => unknown
    end: (...a: unknown[]) => unknown
  }
  const writeHead = r.writeHead.bind(res)
  const write = r.write.bind(res)
  const end = r.end.bind(res)
  let replaced: string | undefined
  r.writeHead = (...a: unknown[]) => {
    const c = challengeOf()
    if (!c) return writeHead(...a)
    replaced = JSON.stringify({ error: c.kind })
    return writeHead(c.kind === 'invalid_token' ? 401 : 403, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(replaced)),
      'cache-control': 'no-store',
      'www-authenticate': challengeHeader(c, resourceMetadataUrl),
    })
  }
  r.write = (...a: unknown[]) => (replaced === undefined ? write(...a) : true)
  r.end = (...a: unknown[]) => (replaced === undefined ? end(...a) : end(replaced))
}

export function createHostedHandler(deps: HostedDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const log = deps.log ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const buildRoster = deps.buildRoster ?? buildHostedRoster
  // RFC 9728 §2. `scopes_supported` IS named (SHAT-9272): a client of the MCP TypeScript SDK reads the scope to ask
  // for from the 401's `scope`, then from THIS document's scopes_supported, then from its own metadata — never from
  // the authorization server's. Without it such a client (OpenClaw 2026.12.11, measured on the stand 15.12.2026)
  // sent /oauth/authorize no scope at all and was refused 400 invalid_scope before the person saw anything.
  const prm = {
    resource: deps.publicUrl,
    authorization_servers: [deps.authorizationServer],
    scopes_supported: [...RESOURCE_SCOPES],
    bearer_methods_supported: ['header'],
  }
  const unauthorized = { 'www-authenticate': noTokenChallenge(deps.resourceMetadataUrl) }
  const invalidToken = { 'www-authenticate': challengeHeader({ kind: 'invalid_token' }, deps.resourceMetadataUrl) }

  async function serve(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const method = req.method ?? 'GET'
    const path = pathOf(req.url)

    if (path === '/healthz') {
      if (method === 'GET' || method === 'HEAD') return writeJson(res, 200, { status: 'ok' })
      return writeJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' })
    }
    if (path === WELL_KNOWN_PRM || path.startsWith(`${WELL_KNOWN_PRM}/`)) {
      if (method === 'GET' || method === 'HEAD') {
        return writeJson(res, 200, prm, { 'cache-control': 'public, max-age=300' })
      }
      return writeJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' })
    }

    const token = bearerOf(req.headers.authorization)
    if (token === undefined) return writeJson(res, 401, { error: 'unauthorized' }, unauthorized)
    if (!isPersonToken(token)) return writeJson(res, 401, { error: 'invalid_token' }, invalidToken)
    if (method !== 'POST') return writeJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' })

    const raw = await readBody(req)
    if (raw === 'too_large') return writeJson(res, 413, { error: 'payload_too_large' }, { connection: 'close' })
    let message: unknown
    try {
      message = JSON.parse(raw.toString('utf8'))
    } catch {
      // The parser's message quotes the input; it is not repeated anywhere.
      return writeJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
    }

    // 🔴 ONE REQUEST'S OBJECTS, AND NOTHING ELSE'S. The client holds THIS request's token; the
    // roster and the server are built from it and dropped when the response closes. Nothing below is kept
    // between requests, so two people's calls cannot meet in this process.
    let challenge: AuthChallenge | undefined
    const client = new ShataleClient(deps.apiBase, token, undefined, {
      extraHeaders: { ...deps.identity.headers(), 'X-Shatale-Via': 'mcp', 'X-Request-Id': requestId },
      fetch: deps.apiFetch,
      onAuthChallenge: (c) => {
        challenge ??= c
      },
    })
    const roster = buildRoster(client)
    // SHAT-9099: the order of a purchase, said on connect — from this roster's own names, so a tool it names and
    // this server does not serve takes the instructions away rather than send the agent looking for it.
    const server = new Server(
      { name: 'shatale-mcp', version: VERSION },
      { capabilities: { tools: {} }, instructions: instructionsFor(roster.tools.map((t) => t.name)) },
    )
    registerToolHandlers(server, roster.tools, roster.handlers)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    })
    relayChallenge(res, () => challenge, deps.resourceMetadataUrl)
    await server.connect(transport)
    await transport.handleRequest(req, res, message)
  }

  return async (req, res) => {
    const requestId = randomUUID()
    res.setHeader('x-request-id', requestId)
    try {
      await serve(req, res, requestId)
    } catch (err) {
      // 🔴 THE CLASS AND THE REQUEST, NEVER THE MESSAGE. And the process stays up: one
      // request's failure is answered on that request.
      log(`[shatale-mcp] hosted request failed: class=${errorClass(err)} request_id=${requestId}`)
      if (!res.headersSent) writeJson(res, 500, { error: 'internal_error', request_id: requestId })
      else res.destroy()
    }
  }
}

export interface HostedListenOptions extends HostedDeps {
  tlsCert: string
  tlsKey: string
  host: string
  port: number
}

/**
 * Listen over TLS — ALWAYS. The edge reaches this process over HTTPS; there is no plain
 * listener to fall back to, so a request with a Bearer in clear text has nowhere to arrive.
 */
export async function startHostedTransport(options: HostedListenOptions): Promise<{ port: number; host: string }> {
  const handle = createHostedHandler(options)
  const server = createHttpsServer({ cert: options.tlsCert, key: options.tlsKey, minVersion: 'TLSv1.2' }, (req, res) => {
    handle(req, res).catch(() => res.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return { port: options.port, host: options.host }
}
