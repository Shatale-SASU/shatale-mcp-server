#!/usr/bin/env node
//
// Controls for the pre-push hook (scripts/hooks/pre-push, SHAT-9474). A hook that lets every push through looks
// exactly like a hook that is never asked, so each case below is a REAL push from a throwaway clone to a throwaway
// bare repository, with the real hook and the real checker, and the verdict is read off git's exit status.
//
//   a commit whose MESSAGE carries an attribution line → refused, nothing reaches the remote;
//   a commit that ADDS such a line                     → refused;
//   a clean commit                                     → pushed (the control: the hook does not refuse everything);
//   a new branch with an attribution commit            → refused (its new commits are read against origin/main);
//   no list configured                                 → refused («not checked» is not «clean»).
//
// The planted lines are put together at run time, so that this file does not trip the check it holds.
// The count is printed with the verdict: «all passed» is true of zero checks.
//
// Run: node scripts/no-team-names-pre-push.controls.mjs

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const attribution = 'Executed' + '-by: someone-1'
const listText = 'Executed' + '-by|Co-Authored' + '-By'

const root = mkdtempSync(join(tmpdir(), 'pre-push-controls-'))
const remote = join(root, 'remote.git')
const work = join(root, 'work')
const listFile = join(root, 'list.txt')
writeFileSync(listFile, listText + '\n')

const env = { ...process.env, GIT_AUTHOR_NAME: 'control', GIT_AUTHOR_EMAIL: 'control@example.com',
  GIT_COMMITTER_NAME: 'control', GIT_COMMITTER_EMAIL: 'control@example.com', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const push = (...args) => spawnSync('git', ['push', ...args], { cwd: work, env, encoding: 'utf8' })

let bad = 0
let ran = 0
const check = (why, ok, detail = '') => {
  ran++
  if (!ok) {
    console.error(`control FAILED: ${why}${detail ? '\n  ' + detail.trim().split('\n').join('\n  ') : ''}`)
    bad++
  }
}

try {
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'init', '-q', '-b', 'main', work)
  // The hook and the checker as they are in this repository, by absolute path: what a clone runs.
  git(work, 'config', 'core.hooksPath', join(repo, 'scripts', 'hooks'))
  git(work, 'remote', 'add', 'origin', remote)
  // The hook calls the checker through the clone's own top level, so the clone carries it, as a real clone does.
  execFileSync('mkdir', ['-p', join(work, 'scripts')])
  execFileSync('cp', [join(repo, 'scripts', 'no-team-names-in-new-commits.sh'), join(work, 'scripts')])
  git(work, 'config', 'shatale.publicDenylistFile', listFile)
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'base')
  // The first push has no origin/main yet: its base is read from the remote ref being created — refused by design.
  const first = push('origin', 'main')
  check('the first push of a branch with no origin/main to read against is refused', first.status !== 0, first.stderr)
  // Seed the remote past the hook, as a repository that already exists would be.
  git(work, 'push', '-q', '--no-verify', 'origin', 'main')
  git(work, 'fetch', '-q', 'origin')

  writeFileSync(join(work, 'a.txt'), 'clean\n')
  git(work, 'add', 'a.txt')
  git(work, 'commit', '-q', '-m', 'a clean change')
  const clean = push('origin', 'main')
  check('a clean commit is pushed (the hook does not refuse everything)', clean.status === 0, clean.stderr)
  git(work, 'fetch', '-q', 'origin')

  git(work, 'commit', '-q', '--allow-empty', '-m', `a change\n\n${attribution}`)
  const inMessage = push('origin', 'main')
  check('a commit whose message carries an attribution line is refused', inMessage.status !== 0, inMessage.stdout + inMessage.stderr)
  check('…and nothing reached the remote', git(remote, 'rev-parse', 'main').trim() === git(work, 'rev-parse', 'origin/main').trim())
  git(work, 'reset', '-q', '--hard', 'origin/main')

  writeFileSync(join(work, 'b.txt'), `${attribution}\n`)
  git(work, 'add', 'b.txt')
  git(work, 'commit', '-q', '-m', 'a change')
  const inLine = push('origin', 'main')
  check('a commit that adds an attribution line is refused', inLine.status !== 0, inLine.stdout + inLine.stderr)
  git(work, 'reset', '-q', '--hard', 'origin/main')

  git(work, 'checkout', '-q', '-b', 'feature')
  git(work, 'commit', '-q', '--allow-empty', '-m', `on a new branch\n\n${attribution}`)
  const newBranch = push('origin', 'feature')
  check('a new branch carrying an attribution commit is refused (read against origin/main)', newBranch.status !== 0,
    newBranch.stdout + newBranch.stderr)
  git(work, 'checkout', '-q', 'main')

  git(work, 'config', '--unset', 'shatale.publicDenylistFile')
  git(work, 'commit', '-q', '--allow-empty', '-m', 'clean, but nobody can check it')
  const noList = push('origin', 'main')
  check('with no list configured the push is refused: not checked is not clean', noList.status !== 0, noList.stderr)
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (ran === 0) bad++
console.log(`pre-push hook controls: ${ran} checks, ${bad === 0 ? 'all passed' : `${bad} FAILED`}`)
process.exit(bad === 0 ? 0 : 1)
