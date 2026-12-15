/** Login-shell environment for POSIX Desktop launches that inherit only the session manager's environment. */

import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { resolveDurationMs } from './duration-env.ts'

const DELIMITER = '_DSH_SHELL_ENV_DELIMITER_'
const MARKER = Buffer.from(`\0${DELIMITER}\0`)
const DUMP = `printf '\\0%s\\0' '${DELIMITER}'; command env -0 || exit; printf '\\0%s\\0' '${DELIMITER}'; exit`
const FALLBACK_SHELLS = ['/bin/zsh', '/bin/bash', '/bin/sh'] as const
/** Keep oh-my-zsh update prompts and tmux autostart plugins from blocking a non-terminal read. */
const PROBE_ENVIRONMENT = { DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true', ZSH_TMUX_AUTOSTART: 'false' } as const
/** Variables that describe the probe shell process rather than the user's configuration. */
const SHELL_SESSION_KEYS = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', ...Object.keys(PROBE_ENVIRONMENT)])
/** Desktop resolves paths such as `DSH_HOME` before the read, so the Host keeps the same inherited values. */
const LAUNCHER_OWNED_PREFIXES = ['DSH_', 'ELECTRON_'] as const

/** Validated login-shell read settings. */
export interface DesktopLoginShellConfig {
  /** Deadline for each candidate shell, in milliseconds. */
  readonly timeoutMs: number
}

/** One candidate shell that did not produce an environment. */
export interface DesktopLoginShellFailure {
  readonly shell: string
  /**
   * `exit <code>`, terminating signal name, spawn error, `timeout`, `aborted`, or `unparsed`
   * for output without both delimiters.
   */
  readonly reason: string
}

/** Environment for the Host and the candidate failures that preceded it. */
export interface DesktopLoginShellResult {
  /** `base` merged with the first successful shell's variables, or `base` itself when none succeeded. */
  readonly environment: NodeJS.ProcessEnv
  readonly failures: readonly DesktopLoginShellFailure[]
}

/** Inputs of {@link readDesktopLoginShellEnvironment} that callers other than tests leave unset. */
export interface DesktopLoginShellReadOptions {
  /** Operating system running Desktop; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Candidates in trial order; defaults to {@link loginShellCandidates}. */
  readonly shells?: readonly string[]
  /** Aborting kills the running candidate's process group and skips the remaining candidates. */
  readonly signal?: AbortSignal
}

/**
 * Resolve login-shell read settings.
 * @param env - Desktop process environment.
 * @returns Validated per-candidate deadline; `DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS` defaults to 10000.
 */
export function resolveDesktopLoginShellConfig(env: NodeJS.ProcessEnv): DesktopLoginShellConfig {
  return { timeoutMs: resolveDurationMs(env, 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS', 10_000) }
}

/**
 * Candidate shells in order: the account record's login shell (not `$SHELL`), then fixed system shells.
 * @returns Distinct absolute candidates; only the fixed shells when the account record is unreadable or empty.
 */
export function loginShellCandidates(): readonly string[] {
  let account: string | null = null
  try { account = userInfo().shell } catch (_error) { /* No account record for this uid: fixed candidates only. */ }
  return [...new Set([...account === null || account === '' ? [] : [account], ...FALLBACK_SHELLS])]
}

/**
 * Extract the variables printed between the two delimiters of the dump command.
 * @param stdout - Probe output, including anything rc files printed around the dump.
 * @returns Variables, or undefined when both delimiters are not present.
 */
export function parseLoginShellOutput(stdout: string): Record<string, string> | undefined {
  const parts = stdout.split('\0')
  const first = parts.indexOf(DELIMITER)
  const last = parts.lastIndexOf(DELIMITER)
  if (first === -1 || first === last) return undefined
  const variables: Record<string, string> = {}
  for (const entry of parts.slice(first + 1, last)) {
    const separator = entry.indexOf('=')
    if (separator > 0) variables[entry.slice(0, separator)] = entry.slice(separator + 1)
  }
  return variables
}

/**
 * Overlay login-shell variables on the inherited environment; shell values win except for
 * probe-session variables and launcher-owned `DSH_*` / `ELECTRON_*` names.
 * @param base - Environment Desktop inherited.
 * @param shell - Variables printed by the login shell.
 * @returns A new environment; neither argument is modified.
 */
export function mergeLoginShellEnvironment(base: NodeJS.ProcessEnv, shell: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const merged = { ...base }
  for (const [key, value] of Object.entries(shell)) {
    if (SHELL_SESSION_KEYS.has(key) || LAUNCHER_OWNED_PREFIXES.some(prefix => key.startsWith(prefix))) continue
    merged[key] = value
  }
  return merged
}

function readShell(
  shell: string, base: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, signal: AbortSignal | undefined,
): Promise<Record<string, string> | string> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) { resolve('aborted'); return }
    let child: ChildProcessByStdio<null, Readable, null>
    try {
      // Interactive login mode runs ~/.zprofile and ~/.zshrc (or the shell's equivalents); stdin is
      // closed so prompts in rc files read EOF instead of waiting.
      child = spawn(shell, ['-ilc', DUMP], {
        cwd, env: { ...base, ...PROBE_ENVIRONMENT }, stdio: ['ignore', 'pipe', 'ignore'], detached: true,
      })
    } catch (error) {
      resolve(String(error))
      return
    }
    const chunks: Buffer[] = []
    let tail = Buffer.alloc(0)
    let markers = 0
    const output = (): Record<string, string> | string => parseLoginShellOutput(Buffer.concat(chunks).toString('utf8')) ?? 'unparsed'
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      const window = Buffer.concat([tail, chunk])
      for (let index = window.indexOf(MARKER); index !== -1; index = window.indexOf(MARKER, index + MARKER.length)) markers++
      tail = window.subarray(Math.max(0, window.length - MARKER.length + 1))
      // Background children started by rc files inherit stdout and can hold it open long after the
      // shell exits, so the read completes at the closing delimiter rather than at `close`.
      if (markers >= 2) finish(output())
    }
    const killGroup = (): void => {
      // An asynchronous spawn failure settles through the error listener before a timer or abort
      // listener can run, so the pid is present here.
      const group = -(child.pid as number)
      try { process.kill(group, 'SIGKILL') } catch (_error) { /* The group already exited. */ }
    }
    // Members that left the process group can keep stdout open after SIGKILL, so a stopped read
    // resolves without waiting for `close`.
    const stop = (reason: 'timeout' | 'aborted'): void => { finish(reason); killGroup() }
    const onAbort = (): void => { stop('aborted') }
    const timer = setTimeout(() => { stop('timeout') }, timeoutMs)
    function finish(result: Record<string, string> | string): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // Keep draining so rc-started children that write to stdout do not fail with EPIPE.
      child.stdout.off('data', onData)
      child.stdout.resume()
      resolve(result)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', onData)
    child.on('error', (error) => { finish(error.message) })
    child.on('close', (code, closeSignal) => {
      if (code !== 0) { finish(closeSignal ?? `exit ${String(code)}`); return }
      finish(output())
    })
  })
}

/**
 * Read the user's login-shell environment once; Windows GUI launches already inherit the registry
 * environment, so `win32` returns `base` unchanged. Never rejects: each failing candidate is
 * recorded and the next one tried, and `base` is returned when all fail or the read is aborted.
 * @param base - Environment Desktop inherited.
 * @param config - Validated read settings.
 * @param options - Platform, candidates, and cancellation.
 * @returns Host environment and the candidate failures that preceded it.
 */
export async function readDesktopLoginShellEnvironment(
  base: NodeJS.ProcessEnv, config: DesktopLoginShellConfig, options: DesktopLoginShellReadOptions = {},
): Promise<DesktopLoginShellResult> {
  const { platform = process.platform, shells = loginShellCandidates(), signal } = options
  if (platform === 'win32') return { environment: base, failures: [] }
  const failures: DesktopLoginShellFailure[] = []
  for (const shell of shells) {
    const result = await readShell(shell, base, homedir(), config.timeoutMs, signal)
    if (typeof result !== 'string') return { environment: mergeLoginShellEnvironment(base, result), failures }
    failures.push({ shell, reason: result })
    if (result === 'aborted') break
  }
  return { environment: base, failures }
}

/** Cache format of {@link readCachedDesktopLoginShellEnvironment}; unknown versions re-read. */
const LOGIN_SHELL_CACHE_VERSION = 1

/** Absolute profile files whose modification invalidates the cached login-shell environment. */
const LOGIN_SHELL_PROFILE_FILES = [
  '/etc/profile', '/etc/zprofile', '/etc/zshrc', '/etc/bash.bashrc',
  '.profile', '.bash_profile', '.bash_login', '.bashrc', '.zshenv', '.zprofile', '.zshrc',
] as const

interface DesktopLoginShellCacheFile {
  version: typeof LOGIN_SHELL_CACHE_VERSION
  /** Account login shell recorded with the variables; switching shells invalidates the entry. */
  shell: string | null
  /** `mtimeMs:size` stamps of every profile file, plus the `/etc/profile.d` listing, as one JSON value. */
  signature: string
  /** Raw variables the successful login shell printed, before merging with the launch environment. */
  variables: Record<string, string>
  /** Candidate failures recorded before the successful shell. */
  failures: readonly DesktopLoginShellFailure[]
}

/** `mtimeMs:size` per existing file, or an absent marker; missing files stay part of the signature. */
function profileFileStamp(file: string): string {
  try { return `${file}:${statSync(file).mtimeMs}:${statSync(file).size}` } catch { return `${file}:absent` }
}

/**
 * Fingerprint every file the login shells read, plus the account shell. Shell startup files are
 * the only inputs of the probe's output, so an unchanged fingerprint reproduces it.
 * @param shell Account login shell, or null when unreadable.
 * @returns JSON signature of the current profile state.
 */
function loginShellSignature(shell: string | null): string {
  const home = homedir()
  const files = LOGIN_SHELL_PROFILE_FILES.map(file => file.startsWith('/') ? file : join(home, file))
  const profileDirectory = '/etc/profile.d'
  let fragments: string[]
  try { fragments = readdirSync(profileDirectory).sort().map(name => profileFileStamp(join(profileDirectory, name))) }
  catch { fragments = [] }
  return JSON.stringify([shell, ...files.map(profileFileStamp), ...fragments])
}

/**
 * Read and validate one cache entry for the current profile signature.
 * @returns The cached variables and recorded failures, or undefined on any mismatch or malformed entry.
 */
async function readLoginShellCache(
  cacheFile: string, signature: string, shell: string | null,
): Promise<{ variables: Record<string, string>; failures: readonly DesktopLoginShellFailure[] } | undefined> {
  let parsed: unknown
  try { parsed = JSON.parse(await readFile(cacheFile, 'utf8')) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const entry = parsed as Partial<DesktopLoginShellCacheFile>
  if (entry.version !== LOGIN_SHELL_CACHE_VERSION || entry.shell !== shell || entry.signature !== signature) return undefined
  // The entry came from unvalidated JSON: the runtime type of every member is checked here.
  const variables: unknown = entry.variables
  if (typeof variables !== 'object' || variables === null
    || Object.values(variables as Record<string, unknown>).some(value => typeof value !== 'string')) return undefined
  const failures: unknown = entry.failures
  if (!Array.isArray(failures) || failures.some(failure =>
    typeof failure !== 'object' || failure === null
    || typeof (failure as { shell?: unknown }).shell !== 'string'
    || typeof (failure as { reason?: unknown }).reason !== 'string')) return undefined
  return { variables: variables as Record<string, string>, failures: failures as readonly DesktopLoginShellFailure[] }
}

/**
 * Read the login-shell environment through a `userData` disk cache. A cache hit skips the probe
 * process (~230 ms of every launch); a miss runs {@link readDesktopLoginShellEnvironment} and
 * records the result. The cache stores only the shell's own variables, so each launch re-merges
 * them onto its inherited environment and keeps `DSH_*` / `ELECTRON_*` launcher values.
 * @param base - Environment Desktop inherited.
 * @param config - Validated read settings.
 * @param cacheFile - Cache path, typically under the application's `userData` directory.
 * @param options - Platform, candidates, and cancellation.
 * @returns Host environment and the candidate failures that preceded it. Never rejects.
 */
export async function readCachedDesktopLoginShellEnvironment(
  base: NodeJS.ProcessEnv, config: DesktopLoginShellConfig, cacheFile: string, options: DesktopLoginShellReadOptions = {},
): Promise<DesktopLoginShellResult> {
  const { platform = process.platform } = options
  if (platform === 'win32') return { environment: base, failures: [] }
  const shell = loginShellCandidates()[0] ?? null
  const signature = loginShellSignature(shell)
  const cached = await readLoginShellCache(cacheFile, signature, shell).catch(() => undefined)
  if (cached !== undefined) return { environment: mergeLoginShellEnvironment(base, cached.variables), failures: cached.failures }
  const result = await readDesktopLoginShellEnvironment(base, config, options)
  // Only a successful shell read is representative: an all-failed or aborted read returns `base`
  // itself, and caching it would pin one bad launch onto every later one.
  if (result.environment !== base) {
    const variables: Record<string, string> = {}
    for (const [key, value] of Object.entries(result.environment)) {
      if (typeof value !== 'string' || value === base[key]) continue
      variables[key] = value
    }
    const entry: DesktopLoginShellCacheFile = { version: LOGIN_SHELL_CACHE_VERSION, shell, signature, variables, failures: result.failures }
    await writeFile(cacheFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 }).catch(() => undefined)
  }
  return result
}
