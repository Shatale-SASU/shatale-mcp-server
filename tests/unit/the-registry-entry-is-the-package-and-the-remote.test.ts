/**
 * SHAT-9258 — THE OFFICIAL MCP REGISTRY ENTRY NAMES THIS PACKAGE AND OUR REMOTE, UNDER OUR DOMAIN.
 *
 * The registry (registry.modelcontextprotocol.io) publishes server.json under its `name`. It accepts
 * the name only from someone who proves control of the namespace. `com.shatale/*` is proved by a DNS
 * TXT record on the apex of shatale.com, which is why the publishing workflow logs in with
 * `login dns --domain shatale.com`. Then the registry checks each package it lists. For npm, the
 * published package.json must carry `mcpName` equal to that same name. Otherwise the publish is
 * refused, at the registry and in front of the release.
 *
 * So four facts have to agree, and each lives in a different file:
 *   - server.json `name` and package.json `mcpName` — one string;
 *   - server.json `version`, its npm entry's `version` and package.json `version` — the release being
 *     published. The workflow also refuses a tag that disagrees with them;
 *   - the npm entry names THIS package on the public npm registry (the only npm registry the official
 *     one accepts);
 *   - the remote is our production MCP endpoint over Streamable HTTP. SSE is deprecated in the spec
 *     and we do not serve it.
 * And the namespace's domain is the one the workflow proves.
 */

import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const workflow = readFileSync(join(root, '.github', 'workflows', 'publish-mcp-registry.yml'), 'utf8')

const NAMESPACE = 'com.shatale'
const REMOTE = 'https://mcp.shatale.com'

/** com.shatale → shatale.com: the domain whose apex TXT record proves the namespace. */
function domainOf(name: string): string {
  return name.split('/')[0].split('.').reverse().join('.')
}

describe('the registry entry (server.json)', () => {
  test('is named under com.shatale, in the shape the registry accepts', () => {
    expect(server.name.startsWith(`${NAMESPACE}/`)).toBe(true)
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    expect(server.name.length).toBeLessThanOrEqual(200)
  })

  test('carries the same name the npm package claims in mcpName', () => {
    expect(pkg.mcpName).toBe(server.name)
  })

  test('is the version package.json releases, and so is its npm entry', () => {
    expect(server.version).toBe(pkg.version)
    const npm = server.packages.filter((p: { registryType: string }) => p.registryType === 'npm')
    expect(npm).toHaveLength(1)
    expect(npm[0].identifier).toBe(pkg.name)
    expect(npm[0].version).toBe(pkg.version)
    expect(npm[0].registryBaseUrl).toBe('https://registry.npmjs.org')
  })

  test('lists our production endpoint as one Streamable HTTP remote, and no SSE', () => {
    expect(server.remotes).toEqual([{ type: 'streamable-http', url: REMOTE }])
  })

  test('keeps the title and description within the registry limits (100 characters each)', () => {
    expect(server.title.length).toBeGreaterThan(0)
    expect(server.title.length).toBeLessThanOrEqual(100)
    expect(server.description.length).toBeGreaterThan(0)
    expect(server.description.length).toBeLessThanOrEqual(100)
  })

  test('is published by a workflow that proves the domain of its namespace', () => {
    expect(domainOf(server.name)).toBe('shatale.com')
    expect(workflow).toContain(`login dns --domain ${domainOf(server.name)}`)
    // The control the line above leans on: the same check on another domain fails.
    expect(workflow).not.toContain('login dns --domain example.com')
  })
})
