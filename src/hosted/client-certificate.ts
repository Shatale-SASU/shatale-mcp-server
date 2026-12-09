import { Agent, fetch as undiciFetch } from 'undici'

/**
 * The hosted server's CLIENT CERTIFICATE towards the Shatale API.
 *
 * The hosted server reaches the API through an internal load balancer whose listener verifies a client
 * certificate (mutual TLS) before any request reaches the API. Without a certificate there is no handshake,
 * so every relayed request fails as `fetch failed` — the service identity header is never even read.
 *
 * Every request of the hosted server to the API goes through ONE connection pool whose TLS connections
 * present this pair. The header (service-identity.ts) is sent as before; the certificate is in addition to it.
 *
 * ⚠️ UNDICI'S OWN FETCH WITH UNDICI'S OWN AGENT. Node's global fetch accepts a `dispatcher`, but the undici bundled
 * into Node and the one installed here are different copies whose versions move independently; a dispatcher of one
 * handed to the fetch of the other is not a supported pairing. Both come from this package, so they always match.
 *
 * Reached only from the hosted entry (start.ts, itself imported dynamically): a stdio launch never loads undici.
 */

export interface ClientPair {
  /** PEM certificate (chain) presented to the API's load balancer. */
  cert: string
  /** PEM private key of that certificate. A secret. */
  key: string
}

export interface ClientCertificateOptions {
  /**
   * The CA to verify the API's SERVER certificate against, INSTEAD of the default roots. Never set by the hosted
   * entry: in production the load balancer's certificate chains to a public root. Tests pass their throwaway CA.
   */
  ca?: string
}

/** A `fetch` whose every HTTPS connection presents `pair`, TLS 1.2 or newer. */
export function fetchWithClientCertificate(pair: ClientPair, options: ClientCertificateOptions = {}): typeof fetch {
  const agent = new Agent({
    connect: {
      cert: pair.cert,
      key: pair.key,
      minVersion: 'TLSv1.2',
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    },
  })
  const relay = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: agent,
    })
  return relay as unknown as typeof fetch
}
