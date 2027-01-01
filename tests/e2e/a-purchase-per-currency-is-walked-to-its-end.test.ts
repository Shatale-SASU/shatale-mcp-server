/**
 * SHAT-9760 — scripts/purchase-chain.mjs, run as the process it is: the built MCP server in between, a
 * stateful stand-in for the API behind it, and the shop played by a separate command, as on staging.
 *
 * The stand-in answers with the API's own words (status, person_hold, person_hold_amount_minor,
 * person_hold_currency). Each refusal below starts from the same walk that passes, with one thing changed.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SENTINEL_CVV, SENTINEL_PAN, cardCredentials } from '../fixtures/api-response-shapes'

const SCRIPT = resolve(import.meta.dirname, '../../scripts/purchase-chain.mjs')
const KEY = 'sk_sandbox_chain_fixture'

interface Purchase {
  id: string
  status: string
  hold: string
  amount: number
  holdCurrency: string
}

/** What one test changes about the world. */
interface World {
  firstStatus?: string
  chargeCurrency?: string
  captureShort?: boolean
  holdNeverReleased?: boolean
  cardless?: boolean
  revealRefused?: boolean
}

let server: Server
let base: string
let dir: string
let world: World
let purchases: Map<string, Purchase>
let calls: string[]

beforeEach(async () => {
  world = {}
  purchases = new Map()
  calls = []
  dir = mkdtempSync(join(tmpdir(), 'purchase-chain-'))
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      calls.push(`${req.method} ${path}`)
      const answer = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const view = (p: Purchase) => ({
        purchase_id: p.id,
        status: p.status,
        person_hold: p.hold,
        person_hold_amount_minor: p.amount,
        person_hold_currency: p.holdCurrency,
      })
      if (req.method === 'POST' && path === '/v1/purchases') {
        const p: Purchase = {
          id: `pur_${purchases.size + 1}`,
          status: world.firstStatus ?? 'payment_ready',
          hold: 'held',
          amount: body.amount_cents,
          holdCurrency: world.chargeCurrency ?? body.currency,
        }
        purchases.set(p.id, p)
        return answer(200, view(p))
      }
      // The shop's side, called by the step command and by nobody else.
      const shop = /^\/shop\/([a-z]+)\/(pur_\d+)$/.exec(path)
      if (shop) {
        const p = purchases.get(shop[2])!
        if (shop[1] === 'approve') p.status = 'payment_ready'
        if (shop[1] === 'pay') {
          p.status = 'completed'
          p.hold = 'captured'
          if (world.captureShort) p.amount -= 1
        }
        if (shop[1] === 'unhold' && !world.holdNeverReleased) p.hold = 'released'
        return answer(200, {})
      }
      const sandboxApprove = /^\/v1\/sandbox\/purchases\/(pur_\d+)\/approve$/.exec(path)
      if (sandboxApprove) {
        purchases.get(sandboxApprove[1])!.status = 'payment_ready'
        return answer(200, { status: 'approved' })
      }
      const one = /^\/v1\/purchases\/(pur_\d+)(\/card-credentials)?$/.exec(path)
      const p = one ? purchases.get(one[1]) : undefined
      if (!p) return answer(404, { error: 'not_found' })
      if (one![2]) {
        if (world.revealRefused) return answer(409, { code: 'not_ready', error: `the card ${SENTINEL_PAN} is not ready` })
        return answer(200, world.cardless ? { ...cardCredentials(), cvv: '' } : cardCredentials())
      }
      if (req.method === 'DELETE') p.status = 'cancelled'
      return answer(200, view(p))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  rmSync(dir, { recursive: true, force: true })
})

/** The shop: tells the stand-in what happened, and writes down what it was given. */
function shopCommand(failOn = ''): string {
  const path = join(dir, 'shop.mjs')
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const step = process.argv[2]
appendFileSync(${JSON.stringify(join(dir, 'steps'))}, JSON.stringify({ step, env: process.env }) + '\\n')
console.log('stdout of the shop')
if (step === ${JSON.stringify(failOn)}) process.exit(7)
await fetch(${JSON.stringify(base)} + '/shop/' + step + '/' + process.env.CHAIN_PURCHASE_ID, { method: 'POST' })
`)
  chmodSync(path, 0o755)
  return path
}

const stepsTaken = (): Array<{ step: string; env: Record<string, string> }> =>
  existsSync(join(dir, 'steps'))
    ? readFileSync(join(dir, 'steps'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    : []

function run(extra: Record<string, string | undefined> = {}): Promise<{ code: number | null; out: string; report: any }> {
  const report = join(dir, 'report.json')
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    SHATALE_API_KEY: KEY,
    SHATALE_API_URL: base,
    CHAIN_PERSON_ID: 'person_1',
    CHAIN_AGENT_ID: 'agt_1',
    CHAIN_MERCHANT: 'test.example',
    CHAIN_APPROVAL: 'policy',
    CHAIN_POLL_MS: '20',
    CHAIN_READY_TIMEOUT_S: '1',
    CHAIN_END_TIMEOUT_S: '1',
    CHAIN_REPORT: report,
    ...extra,
  }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  return new Promise((done) => {
    const child = spawn(process.execPath, [SCRIPT], { env: env as Record<string, string>, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => (out += c))
    child.stderr.on('data', (c: Buffer) => (out += c))
    child.on('close', (code) => done({ code, out, report: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : undefined }))
  })
}

const verdicts = (report: any): string[] => report.cells.map((c: any) => `${c.currency}/${c.ending} ${c.verdict}`)

describe('SHAT-9760: a purchase per currency, walked to its capture and to its release', () => {
  test('every currency reaches both endings, and only then the exit code is 0', async () => {
    const { code, out, report } = await run({ CHAIN_STEP_COMMAND: shopCommand() })
    expect(verdicts(report), out).toEqual(['EUR/capture PASSED', 'EUR/release PASSED', 'USD/capture PASSED', 'USD/release PASSED'])
    expect(code).toBe(0)
    expect(report.ok).toBe(true)
    expect(report.cells[0].reached).toEqual(['requested', 'payment_ready', 'held', 'card', 'paid', 'captured'])
    expect(report.cells[1].reached).toEqual(['requested', 'payment_ready', 'held', 'card', 'held_at_the_shop', 'cancelled', 'unheld_at_the_shop', 'released'])
    expect(out).toContain('USD: 2 of 2 passed')
    expect(stepsTaken().map((s) => s.step)).toEqual(['pay', 'hold', 'unhold', 'pay', 'hold', 'unhold'])
  })

  test('the card, the key and the shop\'s output reach neither the log nor the report, and the shop gets no key', async () => {
    const { out, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), SHATALE_ANYTHING: 'a server switch' })
    // CONTROL: the card was really asked for and really came, or its absence below proves nothing.
    expect(calls.filter((c) => c.endsWith('/card-credentials'))).toHaveLength(4)
    expect(report.cells.every((c: any) => c.reached.includes('card'))).toBe(true)
    for (const secret of [SENTINEL_PAN, SENTINEL_CVV, KEY, 'stdout of the shop']) {
      expect(out).not.toContain(secret)
      expect(JSON.stringify(report)).not.toContain(secret)
    }
    for (const { env } of stepsTaken()) {
      expect(Object.keys(env).filter((k) => k.startsWith('SHATALE_'))).toEqual([])
      expect(JSON.stringify(env)).not.toContain(KEY)
      expect(env.CHAIN_AMOUNT_MINOR).toBe('200')
    }
  })

  test('a refused reveal is told by its code, never by its text', async () => {
    world.revealRefused = true
    const { code, out, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), CHAIN_CURRENCIES: 'EUR', CHAIN_ENDINGS: 'capture' })
    expect(code).toBe(1)
    expect(report.cells[0].why).toMatch(/^reveal_card was refused: /)
    expect(out + JSON.stringify(report)).not.toContain(SENTINEL_PAN)
  })

  test('without a shop the cells are NOT_RUN, nothing is bought, and the run is not green', async () => {
    const { code, report } = await run()
    expect(verdicts(report)).toEqual(['EUR/capture NOT_RUN', 'EUR/release NOT_RUN', 'USD/capture NOT_RUN', 'USD/release NOT_RUN'])
    expect(code).toBe(1)
    expect(calls).toEqual([])
  })

  test('a dollar purchase held in euros is not counted as dollars', async () => {
    world.chargeCurrency = 'EUR'
    const { code, out, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), CHAIN_ENDINGS: 'capture' })
    expect(verdicts(report)).toEqual(['EUR/capture PASSED', 'USD/capture FAILED'])
    expect(report.cells[1].why).toContain('the hold is in EUR, not in USD')
    expect(code).toBe(1)
    expect(out).toContain('USD: 0 of 1 passed')
  })

  test('a capture of another amount is a failure', async () => {
    world.captureShort = true
    const { code, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), CHAIN_CURRENCIES: 'EUR', CHAIN_ENDINGS: 'capture' })
    expect(report.cells[0].why).toBe('captured 199 EUR, asked 200 EUR')
    expect(code).toBe(1)
  })

  test('a hold that stays after the cancel is a failure, not a release', async () => {
    world.holdNeverReleased = true
    const { code, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), CHAIN_CURRENCIES: 'EUR', CHAIN_ENDINGS: 'release' })
    expect(report.cells[0].why).toBe('released: not reached in time (status cancelled, person_hold held)')
    expect(code).toBe(1)
  })

  test('a card with an empty field is a failure', async () => {
    world.cardless = true
    const { code, report } = await run({ CHAIN_STEP_COMMAND: shopCommand(), CHAIN_CURRENCIES: 'EUR', CHAIN_ENDINGS: 'capture' })
    // The server refuses a missing field by itself; an EMPTY one it hands over, so the chain has to look.
    expect(report.cells[0].why).toBe('reveal_card answered without a whole card')
    expect(code).toBe(1)
  })

  test('a shop that fails breaks its own cell, the purchase is cancelled, and the next cell still runs', async () => {
    const { code, report } = await run({ CHAIN_STEP_COMMAND: shopCommand('pay'), CHAIN_CURRENCIES: 'EUR' })
    expect(verdicts(report)).toEqual(['EUR/capture FAILED', 'EUR/release PASSED'])
    expect(report.cells[0].why).toBe('step pay: the command ended with 7')
    expect(report.cells[0].cleanup).toBe('cancel accepted')
    expect(purchases.get('pur_1')!.status).toBe('cancelled')
    expect(code).toBe(1)
  })

  test('approval: nobody is asked, the sandbox tool, or a command — as the caller says', async () => {
    world.firstStatus = 'pending_approval'
    const one = { CHAIN_STEP_COMMAND: shopCommand(), CHAIN_CURRENCIES: 'EUR', CHAIN_ENDINGS: 'capture' }
    const policy = await run({ ...one, CHAIN_APPROVAL: 'policy' })
    expect(policy.report.cells[0].why).toContain('status pending_approval')
    expect(policy.code).toBe(1)
    const tool = await run({ ...one, CHAIN_APPROVAL: 'sandbox-tool' })
    expect(tool.code, tool.out).toBe(0)
    rmSync(join(dir, 'steps'), { force: true })
    const command = await run({ ...one, CHAIN_APPROVAL: 'command' })
    expect(command.code, command.out).toBe(0)
    expect(stepsTaken().map((s) => s.step)).toEqual(['approve', 'pay'])
  })

  test('production is refused for every key, and so is a missing address', async () => {
    const elsewhere = [
      'https://api.shatale.com',
      'https://api.shatale.com.',
      'https://mcp.shatale.com',
      'http://api-staging.shatale.com',
      'https://api-staging.shatale.com.example.com',
      'https://evilapi-staging.shatale.com',
      'https://x.api-staging.shatale.com',
      'https://api-staging.shatale.com@api.shatale.com',
      undefined,
    ]
    for (const url of elsewhere) {
      for (const key of [KEY, 'sk_live_fixture']) {
        const { code, out, report } = await run({ SHATALE_API_URL: url, SHATALE_API_KEY: key, CHAIN_STEP_COMMAND: shopCommand() })
        expect(code, `${url} was accepted: ${out}`).toBe(2)
        // The script's OWN refusal. The server refuses some of these too, and would hide a hole here.
        expect(out).toMatch(/NOT MEASURED: (this chain walks only|SHATALE_API_URL is not set)/)
        expect(out).not.toContain('the MCP server did not start')
        expect(report).toBeUndefined()
      }
    }
    expect(calls).toEqual([])
  })

  test('a configuration that asks for nothing, or for something unknown, is not a pass', async () => {
    const bad: Array<Record<string, string | undefined>> = [
      { CHAIN_CURRENCIES: ' , ' },
      { CHAIN_CURRENCIES: 'EUR,EUR' },
      { CHAIN_CURRENCIES: 'JPY' },
      { CHAIN_ENDINGS: 'refund' },
      { CHAIN_APPROVAL: undefined },
      { CHAIN_APPROVAL: 'command' },
      { CHAIN_AMOUNT_MINOR: '0' },
      { CHAIN_AMOUNT_MINOR: '10001' },
      { CHAIN_PERSON_ID: '' },
    ]
    for (const extra of bad) {
      const { code, out } = await run(extra)
      expect(code, `${JSON.stringify(extra)} was accepted: ${out}`).toBe(2)
    }
    expect(calls).toEqual([])
  })
})
