import { describe, test, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHostedHandler } from '../../src/hosted/transport'
import { buildHostedRoster } from '../../src/hosted/roster'
import { headerSecretIdentity } from '../../src/hosted/service-identity'
import { CARD } from '../harness/panSpellings'

/**
 * One request's failure is answered ON THAT REQUEST, as the error's class
 * and the request's id, and the server goes on serving. The message is never written: it may quote what the
 * caller sent, and here it does — the thrown error carries the test card number.
 */

let http: Server | undefined
afterEach(() => new Promise<void>((r) => (http ? http.close(() => r()) : r())))

async function serve(handler: ReturnType<typeof createHostedHandler>): Promise<number> {
  http = createServer((req, res) => void handler(req, res))
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r))
  return (http.address() as AddressInfo).port
}

function post(port: number, token: string) {
  return fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
}

describe('a failed request does not end the hosted server', () => {
  test('the failing request gets 500 with its id; the log has the class and the id, never the message; the next request is served', async () => {
    const lines: string[] = []
    let calls = 0
    const handler = createHostedHandler({
      publicUrl: 'https://mcp.example.test',
      resourceMetadataUrl: 'https://mcp.example.test/.well-known/oauth-protected-resource',
      authorizationServer: 'https://api.example.test',
      apiBase: 'http://127.0.0.1:9',
      identity: headerSecretIdentity('svc_unit_identity_0123456789abcdefghijkl'),
      apiFetch: fetch,
      log: (l) => lines.push(l),
      buildRoster: (client) => {
        calls += 1
        if (calls === 1) throw new TypeError(`cannot build for ${CARD}`)
        return buildHostedRoster(client)
      },
    })
    const port = await serve(handler)

    const failed = await post(port, 'sp_at_first')
    expect(failed.status).toBe(500)
    const body = await failed.json()
    expect(body).toEqual({ error: 'internal_error', request_id: failed.headers.get('x-request-id') })

    expect(lines).toEqual([`[shatale-mcp] hosted request failed: class=TypeError request_id=${body.request_id}`])
    expect(lines.join('\n')).not.toContain(CARD)
    expect(lines.join('\n')).not.toContain('sp_at_first')

    const next = await post(port, 'sp_at_second')
    expect(next.status).toBe(200)
    const listed = await next.json()
    expect(listed.result.tools.length).toBeGreaterThan(5)
  })
})
