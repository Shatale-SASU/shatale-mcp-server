import { describe, test, expect } from 'vitest'
import { readHostedConfig, resourceMetadataUrlFor } from '../../src/hosted/config'
import { challengeFromApi, challengeHeader, noTokenChallenge } from '../../src/hosted/challenge'
import { readHostedSwitch } from '../../src/hosted/switch'
import { isPersonToken } from '../../src/hosted/transport'

/**
 * The pure rules of the hosted server: when it may start, what it relays as a challenge (the step-up), and which token it relays at all. The process-level behaviour is tests/e2e/hosted-mode.test.ts.
 */

const PEM = '-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----'

describe('the hosted switch', () => {
  test('unset and the two off spellings are off, the two on spellings are on, anything else is refused', () => {
    expect(readHostedSwitch(undefined)).toBe(false)
    expect(readHostedSwitch('')).toBe(false)
    expect(readHostedSwitch('0')).toBe(false)
    expect(readHostedSwitch('1')).toBe(true)
    expect(readHostedSwitch('true')).toBe(true)
    expect(() => readHostedSwitch('yes')).toThrow(/is not a value this server reads/)
  })
})

describe('the hosted configuration', () => {
  const base = {
    SHATALE_MCP_PUBLIC_URL: 'https://mcp.example.test',
    SHATALE_MCP_AUTHORIZATION_SERVER: 'https://api.example.test',
    SHATALE_MCP_SERVICE_IDENTITY: 'svc_unit_identity_0123456789abcdefghijkl',
    SHATALE_MCP_TLS_CERT: PEM,
    SHATALE_MCP_TLS_KEY: PEM,
  }

  test('a publisher key is refused before anything else is read', () => {
    const r = readHostedConfig({ ...base, SHATALE_API_KEY: 'sk_live_x' })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toMatch(/refuses to start holding a publisher key/)
  })

  test('the public URL and the authorization server must be https, without userinfo, query or fragment', () => {
    for (const bad of ['http://mcp.example.test', 'https://u:p@mcp.example.test', 'https://mcp.example.test/?a=1', 'https://mcp.example.test/#x']) {
      const r = readHostedConfig({ ...base, SHATALE_MCP_PUBLIC_URL: bad })
      expect(r.ok, bad).toBe(false)
      expect(!r.ok && r.error, bad).not.toContain('u:p')
    }
    expect(readHostedConfig({ ...base, SHATALE_MCP_AUTHORIZATION_SERVER: 'http://api.example.test' }).ok).toBe(false)
  })

  test('a certificate that does not parse is refused, and its text is not repeated', () => {
    const r = readHostedConfig(base)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toMatch(/do not form a usable certificate/)
    expect(!r.ok && r.error).not.toContain('not a certificate')
  })

  test('the metadata URL follows RFC 9728 §3.1, with and without a path', () => {
    expect(resourceMetadataUrlFor(new URL('https://mcp.example.test'))).toBe(
      'https://mcp.example.test/.well-known/oauth-protected-resource',
    )
    expect(resourceMetadataUrlFor(new URL('https://mcp.example.test/mcp'))).toBe(
      'https://mcp.example.test/.well-known/oauth-protected-resource/mcp',
    )
  })
})

describe('what the API said about the token', () => {
  test('401 is invalid_token, whatever the header', () => {
    expect(challengeFromApi(401, null)).toEqual({ kind: 'invalid_token' })
  })

  test('403 with insufficient_scope and a scope is a step-up, with the API\'s scope', () => {
    expect(challengeFromApi(403, 'Bearer error="insufficient_scope", scope="purchase_cards:reveal"')).toEqual({
      kind: 'insufficient_scope',
      scope: 'purchase_cards:reveal',
    })
  })

  test('403 without that header, with another error, with an unsafe scope or another scheme is no challenge', () => {
    expect(challengeFromApi(403, null)).toBeUndefined()
    expect(challengeFromApi(403, 'Bearer error="invalid_token"')).toBeUndefined()
    expect(challengeFromApi(403, 'Bearer error="insufficient_scope"')).toBeUndefined()
    expect(challengeFromApi(403, 'Bearer error="insufficient_scope", scope="a\\"b"')).toBeUndefined()
    expect(challengeFromApi(403, 'Basic error="insufficient_scope", scope="x"')).toBeUndefined()
    expect(challengeFromApi(403, `Bearer error="insufficient_scope", scope="${'s'.repeat(300)}"`)).toBeUndefined()
    expect(challengeFromApi(500, 'Bearer error="insufficient_scope", scope="x"')).toBeUndefined()
  })

  test('the 401 this server writes never carries a scope; the relayed 403 carries exactly the API\'s', () => {
    const rm = 'https://mcp.example.test/.well-known/oauth-protected-resource'
    expect(noTokenChallenge(rm)).not.toMatch(/scope=/)
    expect(challengeHeader({ kind: 'invalid_token' }, rm)).not.toMatch(/scope=/)
    expect(challengeHeader({ kind: 'insufficient_scope', scope: 'purchase_cards:reveal' }, rm)).toBe(
      `Bearer error="insufficient_scope", scope="purchase_cards:reveal", resource_metadata="${rm}"`,
    )
  })
})

describe('which token is relayed', () => {
  test('only a person\'s access token, printable and bounded', () => {
    expect(isPersonToken('sp_at_abc')).toBe(true)
    for (const t of ['sk_live_abc', 'sk_sandbox_abc', 'sp_rt_abc', 'sp_at_a b', 'sp_at_é', `sp_at_${'a'.repeat(600)}`]) {
      expect(isPersonToken(t), t).toBe(false)
    }
  })
})
