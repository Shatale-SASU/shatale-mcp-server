/**
 * Whether this process is the HOSTED server, read from one variable.
 *
 * Kept in a module with NO imports, for the reason transport-choice.ts gives: index.ts reads it on every
 * start, including every stdio start, and a stdio launch must not pay for the hosted transport.
 *
 * ⚠️ AN UNKNOWN VALUE IS REFUSED, NOT FOLDED INTO "OFF". `SHATALE_MCP_HOSTED=yes` meant as "on" and read
 * as "off" would start the single-key server somebody did not ask for; read as "on" it would start a
 * listener somebody did not ask for. Neither guess is safe, so only the two spellings below are accepted.
 */
export class UnknownHostedSwitchError extends Error {
  constructor(given: string) {
    super(
      `SHATALE_MCP_HOSTED=${JSON.stringify(given)} is not a value this server reads. ` +
        'Use "1" for the hosted server, or leave it unset.',
    )
    this.name = 'UnknownHostedSwitchError'
  }
}

export function readHostedSwitch(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return false
  const given = raw.trim()
  if (given === '1' || given === 'true') return true
  if (given === '0' || given === 'false') return false
  throw new UnknownHostedSwitchError(given)
}
