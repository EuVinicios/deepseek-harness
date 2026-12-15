/** Electron Node-mode startup, with private shell launchers scoped to package installation. */

import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * The directory this runtime records its V8 compile cache in. Node 24 namespaces entries by ABI
 * hash inside the directory, so the Electron processes and the bundled primary-runtime Node share
 * it without colliding; the launcher exports the same path for the main process's own startup.
 * @param environment - Caller environment; an explicit `NODE_COMPILE_CACHE` wins.
 * @returns Compile-cache directory for `NODE_COMPILE_CACHE`.
 */
export function resolveNodeCompileCache(environment: NodeJS.ProcessEnv): string {
  return environment.NODE_COMPILE_CACHE
    ?? join(environment.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'dsh', 'node-compile-cache')
}

/**
 * Select Electron's Node mode and the shell launcher used by package scripts.
 * @param executable - Electron executable running the application.
 * @param bin - Directory containing the node shell launcher.
 * @param environment - Caller environment preserved for plugin execution.
 * @returns Environment for a Node-mode child process.
 */
export function desktopNodeEnvironment(executable: string, bin: string | undefined, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    ELECTRON_RUN_AS_NODE: '1',
    ...(bin === undefined ? {} : { DSH_DESKTOP_NODE_EXECUTABLE: executable, PATH: `${bin}${delimiter}${environment.PATH ?? ''}` }),
  }
}
