/**
 * examples/hermes/config.yaml is a file people copy into ~/.hermes/config.yaml. Its README promises
 * that the profile can only ever run in the sandbox. These cases hold that promise against the file
 * itself: they read it and start the built server with exactly the environment the profile defines.
 *
 * The profile says `npx -y shatale-mcp-server`; the test checks that, then runs the BUILT entry
 * point in its place (npx would fetch the published package from the network, not this tree).
 *
 * No YAML library is a dependency of this package and none is added for one fixed file. The reader
 * below handles only the shape the profile uses and THROWS on any other line, so a profile that
 * grows beyond that shape fails loudly instead of being half-read.
 */
import { describe, test, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { McpTestClient, requireBuiltServer } from '../harness/mcpClient.js'

const ENTRY = resolve(import.meta.dirname, '../../dist/index.js')
requireBuiltServer(ENTRY)

const PROFILE = resolve(import.meta.dirname, '../../examples/hermes/config.yaml')

interface Profile {
  command: string
  args: string[]
  env: Record<string, string>
}

const unquote = (s: string): string => {
  const m = s.trim().match(/^"([^"]*)"$/)
  if (!m) throw new Error(`profile value is not a plain double-quoted string: ${s}`)
  return m[1]
}

export function parseProfile(text: string): Profile {
  const out: Partial<Profile> = {}
  let section: 'root' | 'server' | 'env' = 'root'
  let seenRoot = false
  let seenServer = false
  for (const raw of text.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    if (indent === 0 && line === 'mcp_servers:') { seenRoot = true; section = 'root'; continue }
    if (indent === 2 && line === 'shatale:' && seenRoot) { seenServer = true; section = 'server'; continue }
    if (!seenServer) throw new Error(`unexpected line before mcp_servers.shatale: ${raw}`)
    if (indent === 4 && line === 'env:') { section = 'env'; out.env = {}; continue }
    if (indent === 4 && section !== 'root') {
      section = 'server'
      const m = line.match(/^(command|args):\s*(.+)$/)
      if (!m) throw new Error(`unexpected server field: ${raw}`)
      if (m[1] === 'command') out.command = unquote(m[2])
      else {
        const a = m[2].match(/^\[(.*)\]$/)
        if (!a) throw new Error(`args is not a flow list: ${raw}`)
        out.args = a[1].split(',').map((x) => unquote(x))
      }
      continue
    }
    if (indent === 6 && section === 'env') {
      const m = line.match(/^([A-Z_][A-Z0-9_]*):\s*(.+)$/)
      if (!m) throw new Error(`unexpected env entry: ${raw}`)
      out.env![m[1]] = unquote(m[2])
      continue
    }
    throw new Error(`unexpected line: ${raw}`)
  }
  if (!out.command || !out.args || !out.env) throw new Error('profile lacks command, args or env')
  return out as Profile
}

const profile = parseProfile(readFileSync(PROFILE, 'utf8'))

/** The profile's environment on top of a base that has no mode or key of its own. */
function envOf(over: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('SHATALE_')) base[k] = v
  }
  return { ...base, ...profile.env, ...over }
}

function spawnAndCapture(env: Record<string, string>): Promise<{ stderr: string; code: number | null }> {
  return new Promise((done) => {
    const proc = spawn('node', [ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    proc.stderr!.on('data', (c: Buffer) => (stderr += c.toString()))
    proc.on('close', (code) => done({ stderr, code }))
    // A server that starts waits on stdio forever; killing it (code null) is how "it started" is seen.
    setTimeout(() => proc.kill(), 3000)
  })
}

const LIVE_KEY = 'sk_live_not_a_real_key'
const REFUSAL = 'without SHATALE_MODE=live'

describe('the Hermes profile cannot reach live payments', () => {
  test('the profile launches this package through npx', () => {
    expect(profile.command).toBe('npx')
    expect(profile.args.at(-1)).toBe('shatale-mcp-server')
  })

  test('the profile does not declare SHATALE_MODE, and its key is a sandbox key', () => {
    expect(Object.keys(profile.env)).not.toContain('SHATALE_MODE')
    expect(profile.env.SHATALE_API_KEY).toMatch(/^sk_sandbox_/)
  })

  test('with a live key in place of the sandbox one, the server refuses to start', async () => {
    const { stderr, code } = await spawnAndCapture(envOf({ SHATALE_API_KEY: LIVE_KEY }))
    expect(code).toBe(1)
    expect(stderr).toContain('Refusing to run')
    expect(stderr).toContain(REFUSAL)
  })

  // CONTROL for the case above: the refusal is about the missing intent, nothing else. With the
  // intent declared, the same live key gets no such refusal, so the case above cannot be passing
  // because of some other reason the server dislikes this environment.
  test('CONTROL: the same live key with SHATALE_MODE=live is not refused for missing intent', async () => {
    const { stderr, code } = await spawnAndCapture(envOf({ SHATALE_API_KEY: LIVE_KEY, SHATALE_MODE: 'live' }))
    expect(stderr).not.toContain(REFUSAL)
    expect(stderr).not.toContain('Refusing to run')
    expect(code).toBeNull()
  })

  test('the profile as it is starts in sandbox mode and offers sandbox_create_agent', async () => {
    const client = new McpTestClient({ SHATALE_MODE: '', ...envOf() }, 'hermes-profile')
    try {
      await client.initialize()
      const tools = await client.listTools()
      expect(tools).toContain('sandbox_create_agent')
      expect(client.getStderr()).toContain('demo(sandbox) mode')
    } finally {
      client.close()
    }
  })
})
