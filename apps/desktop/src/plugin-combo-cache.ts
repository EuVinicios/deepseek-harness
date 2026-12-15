/** Process-owned cache for immutable Host plugin-combo responses the renderer cannot cache itself. */

import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One complete response retained by the cache. */
interface CachedWebResponse {
  status: number
  headers: [string, string][]
  body: Uint8Array<ArrayBuffer>
}

/** Disk layout version; unknown versions read as misses and are overwritten. */
const CACHE_FORMAT_VERSION = 1

/** Largest single response kept; bigger immutable bundles stream through every time. */
const MAX_ENTRY_BYTES = 32 * 1024 * 1024

/** Total bytes retained in memory; the least recently used entries leave first. */
const MAX_MEMORY_BYTES = 64 * 1024 * 1024

/** Total bytes retained on disk; the oldest files leave first. */
const MAX_DISK_BYTES = 256 * 1024 * 1024

/** Metadata line kept small enough that the disk scan never reads a body: 8 KiB. */
const METADATA_READ_BYTES = 8 * 1024

/** Serialize one entry: its metadata JSON (with the cache key) on the first line, body bytes after it. */
function encodeEntry(url: string, entry: CachedWebResponse): Buffer {
  const headers = Object.fromEntries(entry.headers)
  const metadata = JSON.stringify({ version: CACHE_FORMAT_VERSION, url, status: entry.status, headers, length: entry.body.length })
  return Buffer.concat([Buffer.from(`${metadata}\n`, 'utf8'), Buffer.from(entry.body.buffer, entry.body.byteOffset, entry.body.length)])
}

/** Decode one entry's metadata, or undefined when any field does not match the stored format. */
function decodeMetadata(metadata: string, bodyLength: number): { url: string; status: number; headers: [string, string][] } | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(metadata) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as { version?: unknown; url?: unknown; status?: unknown; headers?: unknown; length?: unknown }
  if (record.version !== CACHE_FORMAT_VERSION || typeof record.url !== 'string'
    || typeof record.status !== 'number' || record.length !== bodyLength
    || typeof record.headers !== 'object' || record.headers === null) return undefined
  const headers = Object.entries(record.headers as Record<string, unknown>)
    .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
  return { url: record.url, status: record.status, headers }
}

/**
 * Memory-backed, disk-backed store for one URL-addressed response. Keys are complete request
 * URLs, whose plugin-combo revision already distinguishes every immutable bundle; entries
 * outlive process restarts on disk and retire by age once either budget fills.
 */
export class PluginComboCache {
  private readonly memory = new Map<string, CachedWebResponse>()
  private memoryBytes = 0
  private diskBytes = 0
  /** Disk keys with their write age and byte size; the directory is reconciled into it once per process. */
  private readonly diskEntries = new Map<string, { at: number; bytes: number }>()
  private scanning: Promise<void> | undefined

  constructor(private readonly directory: string) {}

  /** The response for one URL, serving memory before disk, or undefined on a miss. */
  async read(url: string): Promise<CachedWebResponse | undefined> {
    const memoryHit = this.memory.get(url)
    if (memoryHit !== undefined) {
      // Refresh insertion order so memory retention follows use, not write time.
      this.memory.delete(url)
      this.memory.set(url, memoryHit)
      return memoryHit
    }
    await this.scanDisk()
    if (!this.diskEntries.has(url)) return undefined
    const file = join(this.directory, this.filename(url))
    let entry: CachedWebResponse | undefined
    try {
      const data = await readFile(file)
      const split = data.indexOf(0x0a)
      if (split >= 0) {
        const decoded = decodeMetadata(data.subarray(0, split).toString('utf8'), data.length - split - 1)
        // A fresh array copies the body into its own buffer, which a Response can carry directly.
        if (decoded !== undefined) {
          entry = { status: decoded.status, headers: decoded.headers, body: new Uint8Array(data.subarray(split + 1)) }
        }
      }
    } catch { return undefined }
    if (entry === undefined) {
      await this.discard(url)
      return undefined
    }
    this.retainMemory(url, entry)
    return entry
  }

  /** Retain one complete response. Failures are contained: the cache stays cold, never wrong. */
  async write(url: string, entry: CachedWebResponse): Promise<void> {
    if (entry.body.length > MAX_ENTRY_BYTES) return
    this.retainMemory(url, entry)
    await this.scanDisk()
    try {
      await mkdir(this.directory, { recursive: true })
      const file = join(this.directory, this.filename(url))
      const data = encodeEntry(url, entry)
      // The metadata line is the commit marker: a body without it reads as a miss.
      await writeFile(file, data)
      const previous = this.diskEntries.get(url)
      this.diskEntries.set(url, { at: Date.now(), bytes: data.length })
      this.diskBytes += data.length - (previous === undefined ? 0 : previous.bytes)
      await this.evictDisk()
    } catch { /* A full or failing disk only costs the next launch's cache hits. */ }
  }

  /** Move one URL into memory retention, evicting the least recently used entries on overflow. */
  private retainMemory(url: string, entry: CachedWebResponse): void {
    const previous = this.memory.get(url)
    this.memory.delete(url)
    this.memory.set(url, entry)
    this.memoryBytes += entry.body.length - (previous === undefined ? 0 : previous.body.length)
    while (this.memoryBytes > MAX_MEMORY_BYTES) {
      const oldest = this.memory.keys().next()
      if (oldest.done === true) return
      const dropped = this.memory.get(oldest.value)
      this.memory.delete(oldest.value)
      this.memoryBytes -= dropped === undefined ? 0 : dropped.body.length
    }
  }

  /** Reconcile the disk directory into retention once per process; later writes keep the map current. */
  private async scanDisk(): Promise<void> {
    this.scanning ??= (async () => {
      let files: string[] = []
      try { files = await readdir(this.directory) } catch { return }
      const ages = new Map<string, { at: number; bytes: number }>()
      for (const file of files) {
        const path = join(this.directory, file)
        try {
          const info = await stat(path)
          if (!info.isFile()) continue
          // Reading only the metadata line keeps the scan proportional to the entry count.
          const handle = await open(path, 'r')
          let url: string | undefined
          try {
            const chunk = Buffer.alloc(METADATA_READ_BYTES)
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0)
            const split = chunk.subarray(0, bytesRead).indexOf(0x0a)
            if (split >= 0) {
              const decoded = decodeMetadata(chunk.subarray(0, split).toString('utf8'), Math.max(0, info.size - split - 1))
              url = decoded?.url
            }
          } finally { await handle.close() }
          if (url === undefined) {
            // A truncated or foreign file can never serve: remove it instead of retaining garbage.
            await rm(path, { force: true })
            continue
          }
          ages.set(url, { at: info.mtimeMs, bytes: info.size })
        } catch { /* An unreadable entry costs nothing: the map simply omits it. */ }
      }
      const ordered = [...ages.entries()].sort((left, right) => left[1].at - right[1].at)
      let bytes = 0
      for (const [, entry] of ordered) bytes += entry.bytes
      for (const [url, entry] of ordered) {
        if (bytes <= MAX_DISK_BYTES) break
        await rm(join(this.directory, this.filename(url)), { force: true }).catch(() => undefined)
        ages.delete(url)
        bytes -= entry.bytes
      }
      for (const [url, entry] of ages) this.diskEntries.set(url, entry)
      this.diskBytes = bytes
    })().finally(() => { this.scanning = undefined })
    await this.scanning
  }

  /** Delete the oldest disk entries until the retained bytes fit the budget. */
  private async evictDisk(): Promise<void> {
    while (this.diskBytes > MAX_DISK_BYTES) {
      const oldest = [...this.diskEntries.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (oldest === undefined) return
      if (!await this.discard(oldest[0])) return
    }
  }

  /** Remove one disk entry and its accounted bytes, returning whether it was retained. */
  private async discard(url: string): Promise<boolean> {
    const retained = this.diskEntries.get(url)
    if (retained === undefined) return false
    this.diskEntries.delete(url)
    this.diskBytes = Math.max(0, this.diskBytes - retained.bytes)
    await rm(join(this.directory, this.filename(url)), { force: true }).catch(() => undefined)
    return true
  }

  /** Stable, collision-free, file-system-safe key for one URL. */
  private filename(url: string): string {
    return createHash('sha256').update(url).digest('hex')
  }
}
