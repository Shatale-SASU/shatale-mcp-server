import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { createServer as createHttpsServer, type Server } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, fetch as undiciFetch } from 'undici'
import { fetchWithClientCertificate } from '../../src/hosted/client-certificate'
import {
  SERVICE_IDENTITY, freePort, hostedEnv, httpsCall, makeTestCert, makeTestPki, mcpCall, rpcResult, runToExit,
  startHostedProcess, toolCall, type HostedProcess, type TestCert, type TestPki,
} from '../harness/hostedServer'

/**
 * THE HOSTED SERVER SHOWS ITS CLIENT CERTIFICATE TO THE API.
 *
 * In production the API is behind a load balancer that verifies a client certificate (mutual TLS): no certificate,
 * no handshake, and every tool call fails before the service identity header is read. The stand-in API here does
 * what that load balancer does — `requestCert` and `rejectUnauthorized` against a CA made for this run — so a
 * request that arrives at all has presented a certificate that CA signed.
 *
 * ⚠️ BOTH DIRECTIONS. A stand-in that answered without a certificate would make "with the pair, 200" prove nothing;
 * so the same server is first shown to REFUSE a request without one, and one signed by another CA.
 */

interface Seen {
  path: string
  /** The CN of the certificate the caller presented — present only because the handshake required it. */
  client: string
  identity?: string
}

class MutualTlsApi {
  readonly seen: Seen[] = []
  /** Handshakes this server refused: the proof a refusal was the server's, not a client that never connected. */
  refusedHandshakes = 0
  private constructor(private readonly server: Server) {}

  static async start(pki: TestPki): Promise<MutualTlsApi> {
    let api!: MutualTlsApi
    const server = createHttpsServer(
      { cert: pki.server.cert, key: pki.server.key, ca: pki.ca, requestCert: true, rejectUnauthorized: true },
      (req, res) => {
        const peer = (req.socket as TLSSocket).getPeerCertificate()
        const identity = req.headers['x-shatale-mcp-identity']
        api.seen.push({
          path: new URL(req.url ?? '/', 'https://127.0.0.1').pathname,
          client: String(peer?.subject?.CN ?? ''),
          identity: Array.isArray(identity) ? identity[0] : identity,
        })
        req.resume()
        req.on('end', () => {
          const body = JSON.stringify({ purchase_id: 'pur_mtls', status: 'pending' })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(body)
        })
      },
    )
    // A refused handshake is an error on the socket, not on the server; keep it out of the run's output.
    api = new MutualTlsApi(server)
    server.on('tlsClientError', () => {
      api.refusedHandshakes += 1
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return api
  }

  get url(): string {
    const addr = this.server.address()
    return `https://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  }

  close(): Promise<void> {
    return new Promise((r) => {
      this.server.closeAllConnections()
      this.server.close(() => r())
    })
  }
}

let pki: TestPki
let api: MutualTlsApi

beforeAll(async () => {
  pki = makeTestPki()
  api = await MutualTlsApi.start(pki)
}, 30_000)

afterAll(async () => {
  await api?.close()
})

/** How one fetch ended: the status, or that it never got an answer (the handshake was refused). */
async function outcome(f: typeof fetch): Promise<string> {
  try {
    const res = await f(`${api.url}/v1/purchases/pur_mtls`, { headers: { 'X-Shatale-MCP-Identity': SERVICE_IDENTITY } })
    await res.arrayBuffer()
    return `status ${res.status}`
  } catch {
    return 'refused'
  }
}

describe('the client certificate, against a server that requires one', () => {
  test('without a pair the handshake is refused and nothing reaches the API', async () => {
    api.seen.length = 0
    const refusedBefore = api.refusedHandshakes
    // The same client and TLS settings save the pair: only the certificate is missing.
    const agent = new Agent({ connect: { ca: pki.ca, minVersion: 'TLSv1.2' } })
    const noPair = ((input: string, init?: object) => undiciFetch(input, { ...init, dispatcher: agent })) as unknown as typeof fetch
    expect(await outcome(noPair)).toBe('refused')
    expect(api.seen).toEqual([])
    // The SERVER refused it — not a client that failed to build or to trust the server.
    await expect.poll(() => api.refusedHandshakes).toBeGreaterThan(refusedBefore)
  })

  test('a pair signed by another CA is refused as well', async () => {
    api.seen.length = 0
    const refusedBefore = api.refusedHandshakes
    expect(await outcome(fetchWithClientCertificate(pki.stranger, { ca: pki.ca }))).toBe('refused')
    expect(api.seen).toEqual([])
    await expect.poll(() => api.refusedHandshakes).toBeGreaterThan(refusedBefore)
  })

  test('with the pair the request is answered 200, and the API saw that certificate', async () => {
    api.seen.length = 0
    expect(await outcome(fetchWithClientCertificate(pki.client, { ca: pki.ca }))).toBe('status 200')
    expect(api.seen).toEqual([{ path: '/v1/purchases/pur_mtls', client: 'mcp-test-client', identity: SERVICE_IDENTITY }])
  })
})

describe('the hosted server, as a process, presents its pair on every relayed request', () => {
  let cert: TestCert
  let hosted: HostedProcess
  let caDir: string

  beforeAll(async () => {
    cert = makeTestCert()
    // The process trusts the stand-in's server certificate the way any Node process trusts an extra CA. The
    // production entry passes no CA of its own: the load balancer's certificate chains to a public root.
    caDir = mkdtempSync(join(tmpdir(), 'shatale-mcp-ca-'))
    writeFileSync(join(caDir, 'ca.pem'), pki.ca)
    const port = await freePort()
    hosted = await startHostedProcess(
      hostedEnv(cert, api.url, port, {
        SHATALE_MCP_CLIENT_CERT: pki.client.cert,
        SHATALE_MCP_CLIENT_KEY: pki.client.key,
        NODE_EXTRA_CA_CERTS: join(caDir, 'ca.pem'),
      }),
      port,
    )
  }, 30_000)

  afterAll(async () => {
    await hosted?.stop()
    rmSync(caDir, { recursive: true, force: true })
  })

  test('a tool call reaches the mutual-TLS API with the client certificate and the service identity header', async () => {
    api.seen.length = 0
    const a = await mcpCall(hosted.port, cert, 'sp_at_person_one', toolCall('get_purchase_status', { purchase_id: 'pur_mtls' }))
    expect(a.status).toBe(200)
    expect(rpcResult(a).result?.isError, a.text).not.toBe(true)
    expect(api.seen).toEqual([{ path: '/v1/purchases/pur_mtls', client: 'mcp-test-client', identity: SERVICE_IDENTITY }])
    // Neither half of the pair is ever written.
    expect(hosted.stdout() + hosted.stderr()).not.toContain('PRIVATE KEY')
  })
})

describe('the hosted server listens where its load balancer looks', () => {
  test('with no port given it listens on 9443 and answers /healthz over its own TLS pair', async () => {
    const cert = makeTestCert()
    const hosted = await startHostedProcess(hostedEnv(cert, api.url, 0, { SHATALE_MCP_HTTP_PORT: undefined }), 9443)
    try {
      const a = await httpsCall(9443, cert, { path: '/healthz' })
      expect(a.status).toBe(200)
      expect(JSON.parse(a.text)).toEqual({ status: 'ok' })
    } finally {
      await hosted.stop()
    }
  }, 30_000)
})

describe('the hosted server refuses to start without a usable client pair', () => {
  let cert: TestCert
  let port: number
  beforeAll(async () => {
    cert = makeTestCert()
    port = await freePort()
  })

  function refuses(extra: Record<string, string | undefined>, says: RegExp): void {
    const r = runToExit(hostedEnv(cert, 'http://127.0.0.1:9', port, extra))
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(says)
    expect(r.stderr).not.toContain('PRIVATE KEY')
    expect(r.stderr).not.toContain('REPLACE_ME')
    expect(r.stdout + r.stderr).not.toMatch(/listening=/)
  }

  test('no pair at all', () => {
    refuses({ SHATALE_MCP_CLIENT_CERT: undefined, SHATALE_MCP_CLIENT_KEY: undefined }, /refuses to start without its client certificate/)
  })
  test('a certificate without its key', () => {
    refuses({ SHATALE_MCP_CLIENT_KEY: undefined }, /refuses to start without its client certificate/)
  })
  test('a key without its certificate', () => {
    refuses({ SHATALE_MCP_CLIENT_CERT: undefined }, /refuses to start without its client certificate/)
  })
  test('the placeholder a secret holds before its value is put', () => {
    refuses(
      { SHATALE_MCP_CLIENT_CERT: 'REPLACE_ME_VIA_PUT_SECRET_VALUE', SHATALE_MCP_CLIENT_KEY: 'REPLACE_ME_VIA_PUT_SECRET_VALUE' },
      /refuses to start without its client certificate/,
    )
  })
  test('a certificate and a key that are not a pair', () => {
    refuses({ SHATALE_MCP_CLIENT_CERT: pki.client.cert, SHATALE_MCP_CLIENT_KEY: pki.stranger.key }, /SHATALE_MCP_CLIENT_CERT and SHATALE_MCP_CLIENT_KEY do not form a usable/)
  })
  test('an RSA certificate with an EC key — a pair TLS would accept and then present nothing', () => {
    refuses({ SHATALE_MCP_CLIENT_CERT: pki.client.cert, SHATALE_MCP_CLIENT_KEY: pki.ecKey }, /SHATALE_MCP_CLIENT_CERT and SHATALE_MCP_CLIENT_KEY do not form a usable/)
  })
})
