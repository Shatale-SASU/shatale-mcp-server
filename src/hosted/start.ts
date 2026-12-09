import { ShataleClient } from '../client.js'
import { turnOffRevealedPanMemory } from '../revealed-pans.js'
import { readHostedConfig } from './config.js'
import { buildHostedRoster } from './roster.js'
import { fetchWithClientCertificate } from './client-certificate.js'
import { headerSecretIdentity } from './service-identity.js'
import { startHostedTransport } from './transport.js'

/**
 * Start the HOSTED server. Reached from index.ts by a DYNAMIC import only, so a stdio launch never
 * loads TLS, the HTTP transport or anything here (tests/unit/the-stdio-path-does-not-pay-for-http.test.ts).
 */
export class HostedConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostedConfigError'
  }
}

export interface HostedStartOptions {
  env: NodeJS.ProcessEnv
  /** The API base index.ts already validated (https, a Shatale host; loopback only for tests). */
  apiBase: string
  /** How the banner names the API: its origin, and `(default)` when nobody chose it. */
  apiWhere: string
}

export async function startHosted(options: HostedStartOptions): Promise<void> {
  const read = readHostedConfig(options.env)
  if (!read.ok) throw new HostedConfigError(read.error)
  const { config } = read

  // Before the first request: no card number is remembered across the people this process serves.
  turnOffRevealedPanMemory()

  const at = await startHostedTransport({
    publicUrl: config.publicUrl,
    resourceMetadataUrl: config.resourceMetadataUrl,
    authorizationServer: config.authorizationServer,
    apiBase: options.apiBase,
    identity: headerSecretIdentity(config.serviceIdentity),
    apiFetch: fetchWithClientCertificate({ cert: config.clientCert, key: config.clientKey }),
    tlsCert: config.tlsCert,
    tlsKey: config.tlsKey,
    host: config.host,
    port: config.port,
  })
  // A roster built only to count it: a client with no token, never called.
  const tools = buildHostedRoster(new ShataleClient(options.apiBase, '')).tools.length
  process.stderr.write(
    `Shatale MCP server started (hosted mode, ${tools} tools, api=${options.apiWhere}) ` +
      `transport=https listening=${at.host}:${at.port} resource=${config.publicUrl}\n`,
  )
}
