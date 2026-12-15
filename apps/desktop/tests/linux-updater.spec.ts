import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getVersion: () => '0.2.2-rc.5' } }))
const { LinuxAppUpdater } = await import('../src/updates/linux/linux-updater.ts')

function fixture(action: string) {
  const dir = mkdtempSync(join(tmpdir(), 'linux update '))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const script = join(dir, 'updater')
  const installed = join(dir, 'installed-version')
  writeFileSync(installed, '0.2.2-rc.5')
  writeFileSync(script, `cd "$(dirname "$0")"
if [ "$1" = "--check-json" ]; then
  echo '{"targetVersion":"0.3.0-rc.2"}'
  exit 0
fi
[ "$1" = "--manual" ] && [ "$2" = "0.3.0-rc.2" ] || exit 1
${action}
`)
  const updater = new LinuxAppUpdater(script, dir, installed)
  const downloaded = vi.fn()
  updater.on('update-downloaded', downloaded)
  return { updater, downloaded, installed }
}

it.skipIf(process.platform !== 'linux').each([
  ['exit 20', /em andamento/u],
  ['exit 21', /tag oficial/u],
  ['exit 22', /rebase/u],
  ['exit 25', /alterações locais/u],
  ['exit 0', /versão disponível mudou/u],
  ['echo 0.4.0 > installed-version', /versão disponível mudou/u],
] as const)('reports a blocked installation without marking the release ready (%s)', async (action, reason) => {
  const { updater, downloaded } = fixture(action)
  expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(true)
  await expect(updater.downloadUpdate()).rejects.toThrow(reason)
  expect(downloaded).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'linux').each([true, false])('accepts the checked release installed by the timer or the button (timer=%s)', async (timer) => {
  const { updater, downloaded, installed } = fixture(timer ? 'exit 1' : 'echo "$2" > installed-version')
  if (timer) writeFileSync(installed, '0.3.0-rc.2')
  expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(true)
  await expect(updater.downloadUpdate()).resolves.toEqual(['0.3.0-rc.2'])
  expect(downloaded).toHaveBeenCalledWith(expect.objectContaining({ version: '0.3.0-rc.2' }))
})
