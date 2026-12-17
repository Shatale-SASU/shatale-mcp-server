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
 *
 * ⚠️ THE WORKFLOW (.github/workflows/publish-mcp-registry.yml) LANDS SEPARATELY: a file under
 * .github/workflows needs a token with workflow rights. Until it is in the tree, the check that reads
 * it is SKIPPED, by name, rather than failing the suite on a missing file or passing on an empty
 * string. The day it lands, the check runs with no edit here.
 *
 * Two more guards live here because they protect the same entry:
 *   - the SHAPE the registry's JSON Schema demands, so an entry the registry would refuse is refused
 *     here first;
 *   - the key script's refusal to make the signing key anywhere inside this repository.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const WORKFLOW = join(root, '.github', 'workflows', 'publish-mcp-registry.yml')
const hasWorkflow = existsSync(WORKFLOW)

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

  test('is named under the domain the workflow has to prove: shatale.com', () => {
    expect(domainOf(server.name)).toBe('shatale.com')
  })

  test.skipIf(!hasWorkflow)(
    'is published by a workflow that proves that domain ' +
      '(SKIPPED while .github/workflows/publish-mcp-registry.yml is not in the tree; it lands separately)',
    () => {
      const workflow = readFileSync(WORKFLOW, 'utf8')
      expect(workflow).toContain(`login dns --domain ${domainOf(server.name)}`)
      // The control the line above leans on: the same check on another domain fails.
      expect(workflow).not.toContain('login dns --domain example.com')
    },
  )
})

/**
 * THE SHAPE THE REGISTRY'S SCHEMA DEMANDS. The registry validates server.json against the JSON Schema
 * named in its `$schema` and refuses an entry that does not fit. Before this check nothing here read a
 * package's transport type or its registryType: a package served by "carrier-pigeon" passed.
 *
 * The suite does not fetch the schema: no network here, and a test that downloads its own yardstick
 * measures the download. The parts this entry touches are copied below FROM THE VERSION server.json
 * DECLARES, 2025-12-11, which is why the first test pins `$schema`. Bumping it without re-reading these
 * lists would leave them describing a schema the registry no longer applies.
 *
 * From https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json:
 *   - the entry requires name, description, version. name is ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$ in 3–200
 *     characters (reverse-DNS namespace, slash, server); description and title 1–100; version ≤ 255;
 *   - remotes[] is StreamableHttpTransport | SseTransport: type 'streamable-http' or 'sse', url required;
 *   - packages[].transport is StdioTransport | StreamableHttpTransport | SseTransport; the two HTTP
 *     ones require a url;
 *   - a package requires registryType, identifier, transport. We also require `version`: a package
 *     entry without one points at whatever npm calls latest, not at the release this entry describes;
 *   - registryType: the registry's package types npm, pypi, oci, nuget, mcpb. Held as a closed list on
 *     purpose; a new type is added here, by someone who read the schema;
 *   - environmentVariables[] requires name; format is one of string, number, boolean, filepath;
 *   - repository requires url and source.
 */
const SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
const REMOTE_TYPES = ['streamable-http', 'sse']
const PACKAGE_TRANSPORT_TYPES = ['stdio', 'streamable-http', 'sse']
const REGISTRY_TYPES = ['npm', 'pypi', 'oci', 'nuget', 'mcpb']
const INPUT_FORMATS = ['string', 'number', 'boolean', 'filepath']
/** The schema's name pattern, narrowed to our namespace. */
const OUR_NAME = new RegExp(`^${NAMESPACE.replace(/\./g, '\\.')}/[a-zA-Z0-9._-]+$`)

type Entry = Record<string, any>

const isText = (v: unknown, min = 1, max = Infinity): boolean =>
  typeof v === 'string' && v.length >= min && v.length <= max
const oneOf = (list: string[], v: unknown): boolean => typeof v === 'string' && list.includes(v)
const said = (v: unknown): string => JSON.stringify(v) ?? 'nothing'

/** Every way `e` departs from the schema shape above; empty means the registry would accept the shape. */
function shapeViolations(e: Entry): string[] {
  const out: string[] = []
  for (const k of ['name', 'description', 'version']) if (!(k in e)) out.push(`${k}: required`)
  if ('name' in e && !(isText(e.name, 3, 200) && OUR_NAME.test(e.name)))
    out.push(`name: ${said(e.name)} is not ${NAMESPACE}/<server> in the schema's pattern`)
  if ('description' in e && !isText(e.description, 1, 100)) out.push('description: must be 1–100 characters')
  if ('title' in e && !isText(e.title, 1, 100)) out.push('title: must be 1–100 characters')
  if ('version' in e && !isText(e.version, 1, 255)) out.push('version: must be 1–255 characters')
  if ('repository' in e && !(isText(e.repository?.url) && isText(e.repository?.source)))
    out.push('repository: url and source are required')

  const remotes: Entry[] = e.remotes ?? []
  const packages: Entry[] = e.packages ?? []
  remotes.forEach((r, i) => {
    if (!oneOf(REMOTE_TYPES, r?.type))
      out.push(`remotes[${i}].type: ${said(r?.type)} is not one of ${REMOTE_TYPES.join(', ')}`)
    if (!(isText(r?.url) && /^https?:\/\//.test(r.url))) out.push(`remotes[${i}].url: required, an http(s) URL`)
  })
  packages.forEach((p, i) => {
    if (!oneOf(REGISTRY_TYPES, p?.registryType))
      out.push(`packages[${i}].registryType: ${said(p?.registryType)} is not one of ${REGISTRY_TYPES.join(', ')}`)
    if (!isText(p?.identifier)) out.push(`packages[${i}].identifier: required`)
    if (!isText(p?.version)) out.push(`packages[${i}].version: required`)
    const t = p?.transport
    if (t === null || typeof t !== 'object') out.push(`packages[${i}].transport: required`)
    else if (!oneOf(PACKAGE_TRANSPORT_TYPES, t.type))
      out.push(`packages[${i}].transport.type: ${said(t.type)} is not one of ${PACKAGE_TRANSPORT_TYPES.join(', ')}`)
    else if (t.type !== 'stdio' && !isText(t.url)) out.push(`packages[${i}].transport.url: required for ${t.type}`)
    const vars: Entry[] = p?.environmentVariables ?? []
    vars.forEach((v, j) => {
      if (!isText(v?.name)) out.push(`packages[${i}].environmentVariables[${j}].name: required`)
      if (v && 'format' in v && !oneOf(INPUT_FORMATS, v.format))
        out.push(`packages[${i}].environmentVariables[${j}].format: ${said(v.format)} is not one of ${INPUT_FORMATS.join(', ')}`)
    })
  })
  if (remotes.length + packages.length === 0) out.push('the entry offers no way to connect: no remote and no package')
  return out
}

describe('the registry entry has the shape the registry schema demands', () => {
  test('declares the schema version whose lists this file copies (2025-12-11)', () => {
    expect(
      server.$schema,
      'the enums in this file were copied from the 2025-12-11 schema. A new $schema needs them re-read ' +
        'from that version first, then SCHEMA_URL moved with it',
    ).toBe(SCHEMA_URL)
  })

  test('fits it', () => {
    expect(shapeViolations(server)).toEqual([])
  })

  test('CONTROL · each rule refuses the entry it is for, and no neighbour carries it', () => {
    // Floors on the control itself: the entry it mutates has what the mutants reach into.
    expect(server.remotes?.length).toBeGreaterThan(0)
    expect(server.packages?.[0]?.environmentVariables?.length).toBeGreaterThan(0)

    const mutants: [string, (e: Entry) => void, string][] = [
      ['a remote by carrier pigeon', (e) => { e.remotes[0].type = 'carrier-pigeon' }, 'remotes[0].type'],
      ['a remote with no url', (e) => { delete e.remotes[0].url }, 'remotes[0].url'],
      ['a package by carrier pigeon', (e) => { e.packages[0].transport.type = 'carrier-pigeon' }, 'packages[0].transport.type'],
      ['a package with no transport', (e) => { delete e.packages[0].transport }, 'packages[0].transport: required'],
      ['an HTTP package transport with no url', (e) => { e.packages[0].transport = { type: 'streamable-http' } }, 'packages[0].transport.url'],
      ['a package from an unknown registry', (e) => { e.packages[0].registryType = 'carrier-pigeon' }, 'packages[0].registryType'],
      ['a package with no identifier', (e) => { delete e.packages[0].identifier }, 'packages[0].identifier'],
      ['a package with no version', (e) => { delete e.packages[0].version }, 'packages[0].version'],
      ['an env var with no name', (e) => { delete e.packages[0].environmentVariables[0].name }, 'environmentVariables[0].name'],
      ['an env var in an unknown format', (e) => { e.packages[0].environmentVariables[0].format = 'carrier-pigeon' }, 'environmentVariables[0].format'],
      ['the old io.github name', (e) => { e.name = 'io.github.Shatale-SASU/shatale-mcp-server' }, 'name:'],
      ['a namespace with no server part', (e) => { e.name = 'com.shatale' }, 'name:'],
      ['no name', (e) => { delete e.name }, 'name: required'],
      ['no description', (e) => { delete e.description }, 'description: required'],
      ['a description over 100 characters', (e) => { e.description = 'x'.repeat(101) }, 'description: must be'],
      ['an empty title', (e) => { e.title = '' }, 'title:'],
      ['no version', (e) => { delete e.version }, 'version: required'],
      ['a repository with no source', (e) => { delete e.repository.source }, 'repository:'],
      ['no remote and no package', (e) => { delete e.remotes; delete e.packages }, 'no way to connect'],
    ]
    for (const [what, mutate, rule] of mutants) {
      const e = structuredClone(server)
      mutate(e)
      const v = shapeViolations(e)
      expect(v, `${what}: must be refused by exactly one rule, the one for ${rule}`).toHaveLength(1)
      expect(v[0], what).toContain(rule)
    }
  })
})

/**
 * THE SIGNING KEY IS NEVER MADE INSIDE THIS REPOSITORY. scripts/mcp-registry-dns-key.sh refuses a
 * target in the tree: one `git add -A` in a public repository would publish the key that proves
 * com.shatale. Its first version resolved only the target's PARENT, and a parent that did not exist
 * yet resolved to nothing: the check passed and `mkdir -p` made the directory inside the tree.
 *
 * ⚠️ NO KEY IS EVER MADE HERE. Every run gets OPENSSL=false. `false version` is not OpenSSL 3, so a
 * run that got past the guard stops at the script's next refusal, before `genpkey`. That next refusal
 * is also what the control expects, which proves the guard does not simply refuse everything.
 */
describe('the key script refuses to make the key inside the repository', () => {
  const KEY_SCRIPT = join(root, 'scripts', 'mcp-registry-dns-key.sh')
  const tag = `${process.pid}-${Date.now()}`
  const leftovers: string[] = []
  let scratch = ''
  let link = ''

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'registry-key-guard-'))
  })
  afterAll(() => {
    // Anything a broken guard made in the tree goes; the link into the repo is unlinked before the
    // scratch directory is removed, so nothing can follow it.
    for (const p of leftovers) rmSync(p, { recursive: true, force: true })
    if (link) unlinkSync(link)
    rmSync(scratch, { recursive: true, force: true })
  })

  function runKeyScript(target: string): { status: number | null; stderr: string } {
    const r = spawnSync('bash', [KEY_SCRIPT, target], {
      encoding: 'utf8',
      env: { ...process.env, OPENSSL: 'false' },
      timeout: 20_000,
    })
    return { status: r.status, stderr: r.stderr ?? '' }
  }

  /** A directory in the repository that does not exist yet, registered for removal if a run makes it. */
  function notYetInRepo(name: string): string {
    const made = join(root, `.registry-key-guard-${name}-${tag}`)
    leftovers.push(made)
    expect(existsSync(made), `${made} exists before the run; the test could not tell what the run made`).toBe(false)
    return made
  }

  test('a target whose parent does not exist yet: refused, and nothing is made', () => {
    const made = notYetInRepo('missing-parent')
    const r = runKeyScript(join(made, 'key'))
    expect(r.stderr).toContain('is inside the repository')
    expect(r.status).toBe(2)
    expect(existsSync(made), 'the refused run left a directory inside the tree').toBe(false)
  })

  test('the same reached through a symlink that points into the repository', () => {
    link = join(scratch, 'into-repo')
    symlinkSync(root, link)
    const made = notYetInRepo('symlink')
    const r = runKeyScript(join(link, `.registry-key-guard-symlink-${tag}`, 'key'))
    expect(r.stderr).toContain('is inside the repository')
    expect(r.status).toBe(2)
    expect(existsSync(made)).toBe(false)
  })

  test("a '..' that climbs out of a directory that does not exist yet: refused", () => {
    // Built by hand: path.join would fold the '..' away, and the script must see them as typed.
    // mkdir -p makes `missing`, then climbs; 64 levels reach '/' from any tmpdir, and the rest of the
    // path names the repository.
    const made = notYetInRepo('climb')
    const target = `${scratch}/missing/${'../'.repeat(64)}${made.replace(/^\/+/, '')}/key`
    const r = runKeyScript(target)
    expect(r.stderr).toContain('cannot tell where')
    expect(r.status).toBe(2)
    expect(existsSync(made)).toBe(false)
    expect(existsSync(join(scratch, 'missing'))).toBe(false)
  })

  test('the repository spelled in another case (a macOS disk ignores it): refused', () => {
    const made = notYetInRepo('case')
    const r = runKeyScript(join(made, 'key').toUpperCase())
    expect(r.stderr).toContain('is inside the repository')
    expect(r.status).toBe(2)
    expect(existsSync(made)).toBe(false)
  })

  test('CONTROL · a target OUTSIDE the repository whose parent does not exist passes the guard, and no key is made', () => {
    const target = join(scratch, 'a', 'b', 'key-dir')
    const r = runKeyScript(target)
    expect(r.stderr).not.toContain('inside the repository')
    expect(r.stderr).not.toContain('cannot tell where')
    // the next refusal, the one OPENSSL=false is there to trigger
    expect(r.stderr).toContain('Ed25519 needs OpenSSL 3')
    expect(r.status).toBe(2)
    expect(existsSync(join(target, 'key.pem'))).toBe(false)
    expect(existsSync(join(target, 'private-key.hex'))).toBe(false)
  })
})
