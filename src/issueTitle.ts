// The title of the issue (or PR) a job works on, read on this computer with the GitHub CLI (`gh`) and its own login,
// so CuriaBots can name the job by it (0.12.0). Only github.com issue/PR URLs, always execFile (no shell), the path
// built from validated parts only, a short timeout, and any failure is just "no title": the job starts the same.
import type { ExecFn } from './cli.ts'

/** gh's own timeout. It runs while Orca creates the worktree, so it rarely adds to the start. */
export const GH_TIMEOUT_MS = 10_000
/** The longest title sent back; the same cap CuriaBots applies to job titles. */
export const MAX_ISSUE_TITLE = 120

/**
 * Where gh is looked for, in order: the `PATH` the plugin host has, then the usual install folders, because a
 * desktop app started from the dock often has a short `PATH` (Homebrew's folders missing on macOS). Only on ENOENT
 * or EACCES (the file is missing or cannot be run) is the next one tried.
 */
export const GH_CANDIDATES = ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', '/home/linuxbrew/.linuxbrew/bin/gh', '/snap/bin/gh']

export interface IssueRef {
  owner: string
  repo: string
  number: number
}

// GitHub's own rules: owner 1-39 of letters, digits and inner hyphens; repository letters, digits, `.`, `_`, `-`.
const ISSUE_PATH = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/(?:issues|pull)\/([1-9][0-9]{0,9})\/?$/

/**
 * The issue or PR an `https://github.com/<owner>/<repo>/(issues|pull)/<n>` URL names, or null for anything else
 * (another host, a port, credentials, another path): those jobs start without a title lookup. Query and fragment
 * (`#issuecomment-…`) are ignored.
 */
export function parseIssueUrl(raw: string): IssueRef | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username !== '' || url.password !== '') return null
  const m = ISSUE_PATH.exec(url.pathname)
  if (!m) return null
  const [, owner, repo, n] = m
  if (repo === '.' || repo === '..') return null
  const number = Number(n)
  if (!Number.isSafeInteger(number)) return null
  return { owner: owner!, repo: repo!, number }
}

// Control characters, and the invisible format characters that reorder or hide text (bidi overrides, zero-width).
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g

/** The title as one clean line of at most `MAX_ISSUE_TITLE` characters, or null if nothing is left. */
export function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const line = raw.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (!line) return null
  const chars = [...line]
  return chars.length > MAX_ISSUE_TITLE ? chars.slice(0, MAX_ISSUE_TITLE - 1).join('').trimEnd() + '…' : line
}

/**
 * What gh runs with on top of the plugin host's environment: never prompts, no update check, no pager or colour,
 * and no variable that would send the request to another host or repository (`--hostname github.com` also pins it).
 * `undefined` removes the variable.
 */
export const GH_ENV: Record<string, string | undefined> = {
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GH_PAGER: 'cat',
  NO_COLOR: '1',
  CLICOLOR_FORCE: undefined,
  GH_FORCE_TTY: undefined,
  GH_HOST: undefined,
  GH_REPO: undefined,
  GH_DEBUG: undefined
}

/** Why there is no title (logged; never the URL or the title). */
export type IssueTitleMiss = 'unsupported_url' | 'gh_missing' | 'timeout' | 'failed' | 'empty'
export type IssueTitleResult = { ok: true; title: string } | { ok: false; reason: IssueTitleMiss; error_code?: string }

/** The argv for one issue: `gh api --hostname github.com --method GET repos/<o>/<r>/issues/<n> --jq .title`. */
export function ghArgs(ref: IssueRef): string[] {
  // The issues endpoint answers for PRs too (a PR is an issue with the same number).
  return ['api', '--hostname', 'github.com', '--method', 'GET', `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`, '--jq', '.title']
}

export async function lookupIssueTitle(issueUrl: string, exec: ExecFn, candidates: readonly string[] = GH_CANDIDATES): Promise<IssueTitleResult> {
  const ref = parseIssueUrl(issueUrl)
  if (!ref) return { ok: false, reason: 'unsupported_url' }
  const args = ghArgs(ref)
  for (const file of candidates) {
    try {
      const { stdout } = await exec(file, args, GH_TIMEOUT_MS, GH_ENV)
      const title = cleanTitle(stdout)
      return title ? { ok: true, title } : { ok: false, reason: 'empty' }
    } catch (error) {
      const e = error as { code?: unknown; killed?: unknown; signal?: unknown }
      // Missing, or not runnable (a broken or foreign file first in PATH): try the next location.
      if (e?.code === 'ENOENT' || e?.code === 'EACCES') continue
      if (e?.killed === true || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT') return { ok: false, reason: 'timeout' }
      // Not logged with gh's output: it can name a private repository.
      return { ok: false, reason: 'failed', ...(typeof e?.code === 'string' || typeof e?.code === 'number' ? { error_code: String(e.code) } : {}) }
    }
  }
  return { ok: false, reason: 'gh_missing' }
}
