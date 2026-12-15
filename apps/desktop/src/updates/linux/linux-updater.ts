/** Native Linux updater adapter for DeepSeek Harness Home Lab. */

import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { app } from 'electron'
import { gt, valid } from 'semver'
import type { AppUpdater, UpdateCheckResult, UpdateDownloadedEvent } from 'electron-updater'
import type { DesktopUpdateChannel } from '../../update-channel.ts'

const execFileAsync = promisify(execFile)

const installRoot = join(homedir(), 'opt/deepseek-harness')

/** @returns The installed helper or the explicitly configured development script. */
export function findLinuxUpdaterScript(): string | undefined {
  const script = process.env.DSH_UPDATER_SCRIPT ?? join(installRoot, 'bin/dsh-updater')
  return existsSync(script) ? script : undefined
}

/** @returns Whether this installation uses a local source build for updates. */
export function isLinuxUpdateSupported(): boolean {
  return process.platform === 'linux' && app.isPackaged && findLinuxUpdaterScript() !== undefined
}

// Only expose known diagnostics to the renderer. Build logs can contain credentials.
function updateFailure(status: number): Error {
  switch (status) {
    case 20: return Object.assign(new Error('Já existe uma atualização em andamento. Aguarde e verifique novamente.'), { code: 'EBUSY' })
    case 21: return new Error('A versão foi anunciada, mas a tag oficial ainda não foi publicada. Tente novamente mais tarde.')
    case 22: return new Error('Conflito ao aplicar o suporte Linux à nova versão. Resolva o rebase no fork. Consulte ~/.local/state/dsh-updater/git.log.')
    case 23: return new Error('A versão disponível mudou. Verifique as atualizações novamente.')
    case 24: return new Error('Não foi possível consultar o canal de atualização. Verifique a conexão.')
    case 25: return new Error('O repositório tem alterações locais ou um rebase em andamento. Conclua as alterações antes de atualizar.')
    default: return new Error('Falha na atualização do DSH para Linux. Consulte git.log e build.log em ~/.local/state/dsh-updater/.')
  }
}

function makeUpdateEvent(version: string): UpdateDownloadedEvent {
  return {
    version,
    files: [],
    path: '',
    // The updater builds and installs from trusted upstream sources; electron-updater's
    // checksum step never runs on this local handoff.
    sha512: '',
    releaseDate: new Date().toISOString(),
    downloadedFile: '',
  }
}

/** Adapter for the version-bound Home Lab build and installation service. */
export class LinuxAppUpdater extends EventEmitter {
  autoDownload = false
  autoInstallOnAppQuit = false
  allowDowngrade = false
  allowPrerelease = true
  channel: DesktopUpdateChannel = 'develop'
  private target: string | undefined

  constructor(
    private readonly script = findLinuxUpdaterScript(),
    private readonly stateDir = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'dsh-updater'),
    private readonly versionFile = join(installRoot, 'installed-version'),
  ) { super() }

  private get channelArgs(): string[] {
    return this.channel === 'stable' ? ['--channel', 'stable'] : []
  }

  /** @returns The checked candidate, including updates already installed by the timer. */
  async checkForUpdates(): Promise<UpdateCheckResult> {
    this.target = undefined
    if (!this.script) throw updateFailure(24)
    try {
      const { stdout } = await execFileAsync('bash', [this.script, '--check-json', ...this.channelArgs], { timeout: 15_000 })
      const data: unknown = JSON.parse(stdout)
      if (typeof data !== 'object' || data === null || !('targetVersion' in data)
        || typeof data.targetVersion !== 'string' || !valid(data.targetVersion)) throw updateFailure(24)
      const updateInfo = makeUpdateEvent(data.targetVersion)
      const isUpdateAvailable = gt(data.targetVersion, app.getVersion())
      if (isUpdateAvailable) this.target = data.targetVersion
      return { updateInfo, versionInfo: updateInfo, isUpdateAvailable }
    } catch (_error) {
      throw updateFailure(24)
    }
  }

  private installed(): string | undefined {
    try { return readFileSync(this.versionFile, 'utf8').trim() }
    catch (_error) { return undefined }
  }

  private async build(script: string, version: string): Promise<void> {
    const unit = 'dsh-updater-manual@' + version + '.service'
    const template = join(homedir(), '.config/systemd/user/dsh-updater-manual@.service')
    const useSystemd = this.channelArgs.length === 0 && script === join(installRoot, 'bin/dsh-updater')
      && existsSync(template) && existsSync(join(process.env.XDG_RUNTIME_DIR ?? '/nonexistent', 'systemd/private'))
    if (useSystemd) {
      try {
        // Type=oneshot: start waits for this job, including its final exit status.
        await execFileAsync('systemctl', ['--user', 'start', unit])
      } catch (_error) {
        const result = await execFileAsync('systemctl', ['--user', 'show', unit, '-p', 'ExecMainStatus', '--value'])
          .catch(() => undefined)
        throw updateFailure(Number(result?.stdout))
      }
    } else {
      try { await execFileAsync('bash', [script, '--manual', version, ...this.channelArgs]) }
      catch (error) {
        throw updateFailure(error instanceof Error && 'code' in error ? Number(error.code) : 1)
      }
    }
  }

  /** @returns The exact confirmed version once the installer has switched the release. */
  async downloadUpdate(): Promise<string[]> {
    const version = this.target
    if (!version || !this.script) throw updateFailure(23)
    if (this.installed() !== version) {
      const progress = setInterval(() => {
        let data: unknown
        try { data = JSON.parse(readFileSync(join(this.stateDir, 'progress.json'), 'utf8')) }
        catch (_error) { return } // No progress file between stages or after cleanup.
        if (typeof data === 'object' && data && 'percent' in data && typeof data.percent === 'number') {
          this.emit('download-progress', { percent: Math.min(99, Math.max(0, data.percent)) })
        }
      }, 1000)
      try { await this.build(this.script, version) }
      finally { clearInterval(progress) }
    }
    if (this.installed() !== version) throw updateFailure(23)
    this.emit('download-progress', { percent: 100 })
    this.emit('update-downloaded', makeUpdateEvent(version))
    return [version]
  }

  /** Electron starts the launcher only after this instance releases the single-instance lock. */
  quitAndInstall(): void {
    const launcher = join(installRoot, 'bin/dsh-launch')
    if (!this.target || this.installed() !== this.target || !existsSync(launcher)) throw updateFailure(23)
    app.relaunch({ execPath: launcher, args: [] })
    app.exit(0)
  }
}

/** @returns A coordinator-owned adapter for the Electron updater methods used by Desktop. */
export function createLinuxUpdater(): AppUpdater {
  return new LinuxAppUpdater() as unknown as AppUpdater
}
