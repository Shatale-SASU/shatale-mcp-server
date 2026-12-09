import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * The pieces every hosted-mode test needs: a throwaway TLS certificate, the hosted server as a
 * real process (its stdout and stderr captured whole, for the canary), an HTTPS client that trusts that one
 * certificate, and a stand-in for the Shatale API that records what the hosted server relays.
 *
 * ⚠️ THE CERTIFICATE IS MADE AT TEST TIME, NOT COMMITTED. A private key in a public repository is a private key
 * in a public repository, whatever it signs; `openssl` is on every CI image this suite runs on. Its absence is
 * an ERROR, not a skip: a hosted suite that skips on a missing tool is green by not running.
 */

export const ENTRY = resolve(import.meta.dirname, '../../dist/index.js')
export const PUBLIC_URL = 'https://mcp.example.test'
export const AUTHORIZATION_SERVER = 'https://api.example.test'
export const RESOURCE_METADATA_URL = `${PUBLIC_URL}/.well-known/oauth-protected-resource`
/** Not a real secret: the hosted server compares nothing with it, the stand-in API only records it. */
export const SERVICE_IDENTITY = 'svc_test_identity_0123456789abcdefghijklmnop'

export interface TestCert {
  cert: string
  key: string
}

export function makeTestCert(): TestCert {
  const dir = mkdtempSync(join(tmpdir(), 'shatale-mcp-hosted-'))
  try {
    const r = spawnSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { encoding: 'utf8' },
    )
    if (r.status !== 0) throw new Error(`openssl could not make the test certificate (status ${r.status})`)
    return { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export interface TestPki {
  /** The CA both certificates below chain to: what a verifying server trusts. */
  ca: string
  /** A server certificate for 127.0.0.1 / localhost, signed by the CA. */
  server: TestCert
  /** A client certificate (extendedKeyUsage clientAuth), signed by the CA. */
  client: TestCert
  /** A client certificate signed by ANOTHER CA, which a server trusting `ca` must refuse. */
  stranger: TestCert
  /** An EC private key that is the half of no certificate here: an RSA certificate with it is not a pair. */
  ecKey: string
}

/**
 * A throwaway CA with a server and a client certificate, for the mutual-TLS tests. Made with `openssl` at test time,
 * like makeTestCert, and for the same reason: no private key is committed.
 */
export function makeTestPki(): TestPki {
  const dir = mkdtempSync(join(tmpdir(), 'shatale-mcp-pki-'))
  const run = (args: string[]) => {
    const r = spawnSync('openssl', args, { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`openssl could not make the test PKI (status ${r.status}): ${args[0]}`)
  }
  const ca = (name: string) => {
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', join(dir, `${name}.key`),
      '-out', join(dir, `${name}.pem`), '-subj', `/CN=${name}`])
  }
  const leaf = (name: string, by: string, cn: string, ext: string): TestCert => {
    writeFileSync(join(dir, `${name}.ext`), ext)
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.csr`),
      '-subj', `/CN=${cn}`])
    run(['x509', '-req', '-in', join(dir, `${name}.csr`), '-CA', join(dir, `${by}.pem`), '-CAkey', join(dir, `${by}.key`),
      '-CAcreateserial', '-days', '1', '-out', join(dir, `${name}.pem`), '-extfile', join(dir, `${name}.ext`)])
    return { cert: readFileSync(join(dir, `${name}.pem`), 'utf8'), key: readFileSync(join(dir, `${name}.key`), 'utf8') }
  }
  try {
    ca('test-ca')
    ca('other-ca')
    return {
      ca: readFileSync(join(dir, 'test-ca.pem'), 'utf8'),
      server: leaf('server', 'test-ca', 'localhost', 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n'),
      client: leaf('client', 'test-ca', 'mcp-test-client', 'extendedKeyUsage=clientAuth\n'),
      stranger: leaf('stranger', 'other-ca', 'mcp-test-stranger', 'extendedKeyUsage=clientAuth\n'),
      ecKey: (run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', join(dir, 'ec.key')]),
        readFileSync(join(dir, 'ec.key'), 'utf8')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => res(port))
    })
  })
}

export function hostedEnv(cert: TestCert, apiUrl: string, port: number, extra: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    SHATALE_MCP_HOSTED: '1',
    SHATALE_API_URL: apiUrl,
    SHATALE_MCP_PUBLIC_URL: PUBLIC_URL,
    SHATALE_MCP_AUTHORIZATION_SERVER: AUTHORIZATION_SERVER,
    SHATALE_MCP_SERVICE_IDENTITY: SERVICE_IDENTITY,
    SHATALE_MCP_TLS_CERT: cert.cert,
    SHATALE_MCP_TLS_KEY: cert.key,
    // The client pair it presents to the API. The stand-in API here is plain HTTP and asks for none; the pair only
    // has to be one, so the server's own does. The mutual-TLS half is tests/e2e/the-hosted-server-presents-a-client-certificate.test.ts.
    SHATALE_MCP_CLIENT_CERT: cert.cert,
    SHATALE_MCP_CLIENT_KEY: cert.key,
    SHATALE_MCP_HTTP_PORT: String(port),
    ...extra,
  }
  // The hosted server must never see a publisher key it was not given on purpose.
  if (!('SHATALE_API_KEY' in extra)) delete env.SHATALE_API_KEY
  delete env.SHATALE_MCP_TRANSPORT
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  return env as NodeJS.ProcessEnv
}

export interface HostedProcess {
  proc: ChildProcess
  port: number
  /** Everything the process has written so far. */
  stdout(): string
  stderr(): string
  stop(): Promise<void>
}

export function startHostedProcess(env: NodeJS.ProcessEnv, port: number): Promise<HostedProcess> {
  const proc = spawn('node', [ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  proc.stdout!.on('data', (c: Buffer) => (out += c.toString()))
  proc.stderr!.on('data', (c: Buffer) => (err += c.toString()))
  proc.on('error', () => {})
  const handle: HostedProcess = {
    proc,
    port,
    stdout: () => out,
    stderr: () => err,
    stop: () =>
      new Promise((res) => {
        if (proc.exitCode !== null) return res()
        proc.once('exit', () => res())
        proc.kill()
      }),
  }
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`the hosted server never said it was listening. stderr:\n${err}`)), 15_000)
    const onData = () => {
      if (err.includes(`transport=https listening=127.0.0.1:${port}`)) {
        clearTimeout(timer)
        proc.stderr!.off('data', onData)
        res(handle)
      }
    }
    proc.stderr!.on('data', onData)
    proc.once('exit', (code) => {
      clearTimeout(timer)
      rej(new Error(`the hosted server exited with ${code} before listening. stderr:\n${err}`))
    })
  })
}

/** Run the entry with this environment and return how it ended — for the refusals to start. */
export function runToExit(env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('node', [ENTRY], { env, encoding: 'utf8', timeout: 15_000 })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export interface HttpsAnswer {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}

export function httpsCall(
  port: number,
  cert: TestCert,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<HttpsAnswer> {
  return new Promise((res, rej) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/',
        headers: opts.headers,
        ca: cert.cert,
        servername: 'localhost',
      },
      (r) => {
        let text = ''
        r.setEncoding('utf8')
        r.on('data', (c: string) => (text += c))
        r.on('end', () => res({ status: r.statusCode ?? 0, headers: r.headers, text }))
      },
    )
    req.on('error', rej)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

/** One MCP JSON-RPC request over the hosted server, as a client sends it. */
export function mcpCall(port: number, cert: TestCert, token: string | undefined, message: unknown): Promise<HttpsAnswer> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  return httpsCall(port, cert, { method: 'POST', path: '/', headers, body: JSON.stringify(message) })
}

let rpcId = 0
export function toolCall(name: string, args: Record<string, unknown>) {
  rpcId += 1
  return { jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }
}

export function listTools() {
  rpcId += 1
  return { jsonrpc: '2.0', id: rpcId, method: 'tools/list', params: {} }
}

export interface RelayedRequest {
  method: string
  path: string
  query: Record<string, string>
  authorization?: string
  identity?: string
  via?: string
  requestId?: string
}

export type ApiAnswer = { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number }

/**
 * The Shatale API as the hosted server meets it. Every request is recorded with the headers the hosted server
 * is responsible for; the answer is the test's (`answer`), defaulting to a pending purchase.
 */
export class HostedApi {
  readonly requests: RelayedRequest[] = []
  answer: (r: RelayedRequest) => ApiAnswer = (r) => ({
    status: 200,
    body: { purchase_id: r.path.split('/')[3] ?? 'pur_x', status: 'pending' },
  })
  private constructor(private readonly server: Server) {}

  static async start(): Promise<HostedApi> {
    let api!: HostedApi
    const server = createHttpServer((req, res) => api.handle(req, res))
    api = new HostedApi(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return api
  }

  get url(): string {
    const addr = this.server.address()
    return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  }

  close(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()))
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    req.resume()
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const h = (n: string) => {
        const v = req.headers[n]
        return Array.isArray(v) ? v[0] : v
      }
      const rec: RelayedRequest = {
        method: req.method ?? 'GET',
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        authorization: h('authorization'),
        identity: h('x-shatale-mcp-identity'),
        via: h('x-shatale-via'),
        requestId: h('x-request-id'),
      }
      this.requests.push(rec)
      const a = this.answer(rec)
      const send = () => {
        const text = a.body === undefined ? '' : JSON.stringify(a.body)
        res.writeHead(a.status, { 'content-type': 'application/json', ...(a.headers ?? {}) })
        res.end(text)
      }
      if (a.delayMs) setTimeout(send, a.delayMs)
      else send()
    })
  }
}

/** The JSON-RPC message in an answer (the hosted server answers JSON, never an event stream). */
export function rpcResult(a: HttpsAnswer): any {
  return JSON.parse(a.text)
}
