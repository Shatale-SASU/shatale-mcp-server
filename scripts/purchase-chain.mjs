#!/usr/bin/env node
/**
 * SHAT-9760 — one purchase per currency and per ending, walked through the BUILT MCP server.
 *
 *   request_purchase → approval → payment_ready → reveal_card → the shop's side → captured | released
 *
 * WHY IT IS NOT ANOTHER CASE OF THE NIGHTLY SUITE. The nightly walks a sandbox key, whose card is a demo
 * card: nothing is held at an issuer, so nothing can be captured or released. This walk is for a deployment
 * where a real (test-mode) hold and a real issuer sandbox stand behind the purchase, and the shop's side is
 * played by a command the caller gives. That command runs where the issuer's sandbox can be reached; this
 * file knows nothing about any issuer.
 *
 * WHAT IT REFUSES
 *   · any API host but the staging one and loopback, for EVERY key. There is no override: a purchase chain
 *     that can be pointed at production by one variable will be, once.
 *   · to call a cell green that did not run to its end. A missing command, a missing answer and a skipped
 *     step are NOT_RUN or FAILED, and the exit code is 0 only when every asked cell PASSED.
 *
 * WHAT IT NEVER WRITES: the card, the key, or the text of an answer. A card reveal is reduced to "arrived"
 * where it is read, and a refusal to its code.
 *
 * Exit codes: 0 every asked cell passed · 1 at least one did not · 2 could not measure (bad configuration,
 * the server did not start).
 *
 * Environment (the server's own variables — SHATALE_API_KEY, SHATALE_API_URL, SHATALE_MODE and its other
 * live-key switches — are passed to it as they are; this script sets none of them):
 *   CHAIN_PERSON_ID, CHAIN_AGENT_ID, CHAIN_MERCHANT   whom, by whom, where
 *   CHAIN_AMOUNT_MINOR     default 200, at most 10000 (100.00): a slip of the keyboard is refused, not bought
 *   CHAIN_CURRENCIES       default EUR,USD
 *   CHAIN_ENDINGS          default capture,release
 *   CHAIN_APPROVAL         policy (nobody is asked) | sandbox-tool | command
 *   CHAIN_STEP_COMMAND     an executable, called with one argument — the step:
 *                            approve   (CHAIN_APPROVAL=command) the person says yes
 *                            pay       the shop holds and settles the amount
 *                            hold      the shop holds the amount and does not settle
 *                            unhold    the shop lets the hold go
 *                          It gets CHAIN_PURCHASE_ID, CHAIN_CURRENCY, CHAIN_AMOUNT_MINOR, CHAIN_ENDING,
 *                          and neither the API key nor the server's switches.
 *   CHAIN_READY_TIMEOUT_S  default 180    CHAIN_END_TIMEOUT_S  default 600    CHAIN_POLL_MS  default 3000
 *   CHAIN_REPORT           a path for the JSON report
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const STAGING_HOST = 'api-staging.shatale.com'
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
const MAX_AMOUNT_MINOR = 10_000
const ENDINGS = ['capture', 'release']
const APPROVALS = ['policy', 'sandbox-tool', 'command']
// Two decimals each. A currency not here is refused rather than scaled by a guess.
const MINOR_PER_MAJOR = { EUR: 100, USD: 100, GBP: 100 }
// Statuses a purchase does not come back from on its way to a card.
const DEAD_BEFORE_CARD = new Set(['blocked', 'failed', 'cancelled', 'rejected', 'expired', 'abandoned',
  'onboarding_required', 'delegation_required', 'user_resolution_required', 'profile_completion_required', 'kyc_required'])

export class NotMeasured extends Error {}
class CellFailed extends Error {}

const listOf = (raw, fallback, name) => {
  const items = (raw ?? fallback).split(',').map((s) => s.trim()).filter(Boolean)
  if (items.length === 0) throw new NotMeasured(`${name} names nothing, so there is nothing to walk`)
  if (new Set(items).size !== items.length) throw new NotMeasured(`${name} names the same value twice`)
  return items
}

const wholeNumber = (raw, fallback, name) => {
  const text = raw ?? String(fallback)
  if (!/^[1-9][0-9]{0,8}$/.test(text)) throw new NotMeasured(`${name} must be a whole number above zero`)
  return Number(text)
}

export function requireTestHost(raw) {
  // No default on purpose: the server's own default is production.
  if (!raw) throw new NotMeasured('SHATALE_API_URL is not set. The server would then use production; this chain never does')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new NotMeasured('SHATALE_API_URL is not a URL')
  }
  const staging = url.protocol === 'https:' && url.hostname === STAGING_HOST && url.port === ''
  if (!staging && !LOOPBACK.has(url.hostname)) {
    throw new NotMeasured(`this chain walks only ${STAGING_HOST} over https, or loopback. It was given ${url.hostname}`)
  }
}

export function readConfig(env) {
  requireTestHost(env.SHATALE_API_URL)
  for (const name of ['SHATALE_API_KEY', 'CHAIN_PERSON_ID', 'CHAIN_AGENT_ID', 'CHAIN_MERCHANT', 'CHAIN_APPROVAL']) {
    if (!env[name]) throw new NotMeasured(`${name} is not set`)
  }
  const currencies = listOf(env.CHAIN_CURRENCIES, 'EUR,USD', 'CHAIN_CURRENCIES')
  for (const c of currencies) {
    if (!Object.hasOwn(MINOR_PER_MAJOR, c)) throw new NotMeasured(`CHAIN_CURRENCIES: ${c} is not a currency this chain can scale`)
  }
  const endings = listOf(env.CHAIN_ENDINGS, 'capture,release', 'CHAIN_ENDINGS')
  for (const e of endings) {
    if (!ENDINGS.includes(e)) throw new NotMeasured(`CHAIN_ENDINGS: ${e} is not one of ${ENDINGS.join(', ')}`)
  }
  if (!APPROVALS.includes(env.CHAIN_APPROVAL)) throw new NotMeasured(`CHAIN_APPROVAL is not one of ${APPROVALS.join(', ')}`)
  if (env.CHAIN_APPROVAL === 'command' && !env.CHAIN_STEP_COMMAND) {
    throw new NotMeasured('CHAIN_APPROVAL=command needs CHAIN_STEP_COMMAND')
  }
  const amountMinor = wholeNumber(env.CHAIN_AMOUNT_MINOR, 200, 'CHAIN_AMOUNT_MINOR')
  if (amountMinor > MAX_AMOUNT_MINOR) throw new NotMeasured(`CHAIN_AMOUNT_MINOR is above ${MAX_AMOUNT_MINOR}`)
  return {
    currencies,
    endings,
    approval: env.CHAIN_APPROVAL,
    person: env.CHAIN_PERSON_ID,
    agent: env.CHAIN_AGENT_ID,
    merchant: env.CHAIN_MERCHANT,
    amountMinor,
    stepCommand: env.CHAIN_STEP_COMMAND || undefined,
    readyMs: wholeNumber(env.CHAIN_READY_TIMEOUT_S, 180, 'CHAIN_READY_TIMEOUT_S') * 1000,
    endMs: wholeNumber(env.CHAIN_END_TIMEOUT_S, 600, 'CHAIN_END_TIMEOUT_S') * 1000,
    pollMs: wholeNumber(env.CHAIN_POLL_MS, 3000, 'CHAIN_POLL_MS'),
  }
}

/** The answer as an object, or a failure that carries the tool's name and the refusal's code — never its text. */
async function call(client, name, args) {
  let result
  try {
    result = await client.callTool({ name, arguments: args })
  } catch {
    throw new CellFailed(`${name}: no answer from the server`)
  }
  let body
  try {
    body = JSON.parse(result.content?.[0]?.text)
  } catch {
    body = undefined
  }
  if (result.isError) {
    const code = body?.code ?? body?.error?.code ?? body?.error
    throw new CellFailed(`${name} was refused: ${typeof code === 'string' && /^[a-z0-9_]{1,80}$/.test(code) ? code : 'no readable code'}`)
  }
  if (body === null || typeof body !== 'object') throw new CellFailed(`${name} answered something that is not an object`)
  return body
}

function runStep(cfg, step, facts, env) {
  const childEnv = { ...env, ...facts }
  // The step plays the shop or the person. It has no business with the publisher's key or the live switches.
  for (const name of Object.keys(childEnv)) if (name.startsWith('SHATALE_')) delete childEnv[name]
  return new Promise((done, fail) => {
    const child = spawn(cfg.stepCommand, [step], { env: childEnv, stdio: ['ignore', 'ignore', 'inherit'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      fail(new CellFailed(`step ${step}: no end in time`))
    }, cfg.endMs)
    child.on('error', () => {
      clearTimeout(timer)
      fail(new CellFailed(`step ${step}: the command did not start`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) done()
      else fail(new CellFailed(`step ${step}: the command ended with ${code ?? 'a signal'}`))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sawOf = (p) => `status ${p?.status ?? 'absent'}, person_hold ${p?.person_hold ?? 'absent'}`

/** Reads the purchase until `ready` says yes, `dead` says no, or the time is up. */
async function until(client, cfg, id, limitMs, what, ready, dead) {
  const endsBy = performance.now() + limitMs
  for (;;) {
    const p = await call(client, 'get_purchase_status', { purchase_id: id, publisher_user_id: cfg.person })
    if (p.purchase_id !== id) throw new CellFailed('the status read answered about another purchase')
    if (ready(p)) return p
    if (dead(p)) throw new CellFailed(`${what}: the purchase ended elsewhere (${sawOf(p)})`)
    if (performance.now() + cfg.pollMs > endsBy) throw new CellFailed(`${what}: not reached in time (${sawOf(p)})`)
    await sleep(cfg.pollMs)
  }
}

export async function walkCell(client, cfg, currency, ending, env) {
  const cell = { currency, ending, verdict: 'FAILED', reached: [], purchase_id: null, why: null }
  const step = (name) => cell.reached.push(name)
  if (!cfg.stepCommand) {
    cell.verdict = 'NOT_RUN'
    cell.why = 'CHAIN_STEP_COMMAND is not set, so nobody plays the shop and no ending can be reached'
    return cell
  }
  let ended = false
  try {
    const asked = await call(client, 'request_purchase', {
      publisher_user_id: cfg.person,
      agent_id: cfg.agent,
      merchant: cfg.merchant,
      amount: cfg.amountMinor / MINOR_PER_MAJOR[currency],
      currency,
      description: `purchase chain: ${currency}, ${ending}`,
    })
    const id = asked.purchase_id
    if (typeof id !== 'string' || id === '') throw new CellFailed('request_purchase answered without a purchase_id')
    cell.purchase_id = id
    step('requested')
    const facts = { CHAIN_PURCHASE_ID: id, CHAIN_CURRENCY: currency, CHAIN_AMOUNT_MINOR: String(cfg.amountMinor), CHAIN_ENDING: ending }

    if (cfg.approval === 'sandbox-tool') await call(client, 'sandbox_approve_purchase', { purchase_id: id })
    if (cfg.approval === 'command') await runStep(cfg, 'approve', facts, env)

    const waitsForNobody = (p) => cfg.approval === 'policy' && p.status === 'pending_approval'
    const ready = await until(client, cfg, id, cfg.readyMs, 'payment_ready',
      (p) => p.status === 'payment_ready', (p) => DEAD_BEFORE_CARD.has(p.status) || waitsForNobody(p))
    step('payment_ready')

    // A purchase priced in dollars may be charged in euros when the dollar charge is off. Such a run says
    // nothing about dollars, and must not be counted as if it did.
    if (ready.person_hold !== 'held') throw new CellFailed(`the card is ready and nothing is held (${sawOf(ready)})`)
    if (ready.person_hold_currency !== currency) {
      throw new CellFailed(`the hold is in ${ready.person_hold_currency ?? 'no named currency'}, not in ${currency}`)
    }
    step('held')

    // Read and dropped on this line: neither the answer nor any part of it leaves the expression.
    const arrived = await call(client, 'reveal_card', { purchase_id: id, publisher_user_id: cfg.person })
      .then((card) => ['pan', 'cvv', 'exp_month', 'exp_year'].every((k) => typeof card[k] === 'string' && card[k] !== ''))
    if (!arrived) throw new CellFailed('reveal_card answered without a whole card')
    step('card')

    if (ending === 'capture') {
      await runStep(cfg, 'pay', facts, env)
      step('paid')
      const end = await until(client, cfg, id, cfg.endMs, 'captured',
        (p) => p.status === 'completed' && p.person_hold === 'captured',
        (p) => p.person_hold === 'released' || p.person_hold === 'none')
      if (end.person_hold_amount_minor !== cfg.amountMinor || end.person_hold_currency !== currency) {
        throw new CellFailed(`captured ${end.person_hold_amount_minor} ${end.person_hold_currency}, asked ${cfg.amountMinor} ${currency}`)
      }
      step('captured')
    } else {
      await runStep(cfg, 'hold', facts, env)
      step('held_at_the_shop')
      await call(client, 'cancel_purchase', { purchase_id: id, publisher_user_id: cfg.person, reason: 'purchase chain: release' })
      step('cancelled')
      await runStep(cfg, 'unhold', facts, env)
      step('unheld_at_the_shop')
      await until(client, cfg, id, cfg.endMs, 'released',
        (p) => p.status === 'cancelled' && p.person_hold === 'released', (p) => p.person_hold === 'captured')
      step('released')
    }
    ended = true
    cell.verdict = 'PASSED'
  } catch (err) {
    cell.why = err instanceof CellFailed ? err.message : `unexpected: ${err?.name ?? 'error'}`
  }
  if (!ended && cell.purchase_id) {
    // A walk that broke half-way must not leave a hold behind if one cancel can end it. The verdict stays.
    try {
      await call(client, 'cancel_purchase', { purchase_id: cell.purchase_id, publisher_user_id: cfg.person, reason: 'purchase chain: broken walk' })
      cell.cleanup = 'cancel accepted'
    } catch {
      cell.cleanup = 'NOT CANCELLED — look at this purchase by hand'
    }
  }
  return cell
}

/** 0 only when the cells are exactly the asked ones and every one of them passed. */
export function exitCodeOf(cfg, cells) {
  const asked = cfg.currencies.flatMap((c) => cfg.endings.map((e) => `${c}/${e}`))
  const passed = new Set(cells.filter((c) => c.verdict === 'PASSED').map((c) => `${c.currency}/${c.ending}`))
  return asked.length > 0 && cells.length === asked.length && asked.every((k) => passed.has(k)) ? 0 : 1
}

export async function main(env = process.env, entry = resolve(import.meta.dirname, '../dist/index.js')) {
  let cfg
  try {
    cfg = readConfig(env)
  } catch (err) {
    if (!(err instanceof NotMeasured)) throw err
    console.error(`NOT MEASURED: ${err.message}`)
    return 2
  }
  const client = new Client({ name: 'purchase-chain', version: '1.0.0' })
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)),
      stderr: 'inherit',
    }))
  } catch {
    console.error('NOT MEASURED: the MCP server did not start — its own reason is above, and dist/ must be built')
    return 2
  }
  const cells = []
  try {
    // One at a time: two open purchases of one person at one shop answer differently from one.
    for (const currency of cfg.currencies) {
      for (const ending of cfg.endings) {
        const cell = await walkCell(client, cfg, currency, ending, env)
        cells.push(cell)
        console.log(`${cell.verdict} ${currency}/${ending} purchase=${cell.purchase_id ?? '-'} reached=${cell.reached.join('>') || '-'}` +
          `${cell.why ? ` why=${cell.why}` : ''}${cell.cleanup ? ` cleanup=${cell.cleanup}` : ''}`)
      }
    }
  } finally {
    await client.close()
  }
  const code = exitCodeOf(cfg, cells)
  for (const currency of cfg.currencies) {
    const mine = cells.filter((c) => c.currency === currency)
    console.log(`${currency}: ${mine.filter((c) => c.verdict === 'PASSED').length} of ${cfg.endings.length} passed`)
  }
  if (env.CHAIN_REPORT) writeFileSync(env.CHAIN_REPORT, JSON.stringify({ ok: code === 0, asked: { currencies: cfg.currencies, endings: cfg.endings }, cells }, null, 2) + '\n')
  return code
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main())
