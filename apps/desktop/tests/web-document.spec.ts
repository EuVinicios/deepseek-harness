import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginComboCache } from '../src/plugin-combo-cache.ts'
import { forwardWebRequest, removeLegacyHostCookies, serveWebDocument } from '../src/web-document.ts'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serves the Web entry and assets without starting or contacting a Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-'))
  roots.push(root)
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'index.html'), '<html><head></head><body><script src="assets/entry.js"></script></body></html>')
  await writeFile(join(root, 'assets/entry.js'), 'globalThis.entryLoaded = true')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await serveWebDocument(new Request('dsh-app://app/'), root)
  const html = await response.text()
  expect(html.indexOf('Promise.withResolvers()')).toBeLessThan(html.indexOf('assets/entry.js'))
  const asset = await serveWebDocument(new Request('dsh-app://app/assets/entry.js'), root)
  expect(await asset.text()).toContain('entryLoaded')
  expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  expect((await serveWebDocument(new Request('dsh-app://app/'), root)).headers.get('cache-control')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  expect((await serveWebDocument(new Request('dsh-app://app/%2e%2e%2fprivate'), root)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://app/missing.js'), root)).status).toBe(404)
})

it('forwards upload bytes and cancellation with Host credentials while keeping the response streaming', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
  const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-encoding': 'gzip', 'set-cookie': 'private' } }))
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/upload?name=file', {
    method: 'POST', body: 'upload bytes',
    headers: { origin: 'dsh-app://app', cookie: 'untrusted', host: 'untrusted', 'sec-fetch-site': 'cross-site', accept: 'text/plain' },
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'dsh-desktop-session=owned')
  const [target, init] = fetch.mock.calls[0] as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:1234/api/upload?name=file')
  expect(new Headers(init.headers).get('cookie')).toBe('dsh-desktop-session=owned')
  for (const name of ['origin', 'host', 'sec-fetch-site']) expect(new Headers(init.headers).get(name)).toBeNull()
  expect(new Headers(init.headers).get('accept')).toBe('text/plain')
  expect(request.headers.get('cookie')).toBe('untrusted')
  expect(init.signal).toBe(request.signal)
  expect(init.body).toBe(request.body)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(response.headers.get('content-encoding')).toBeNull()
  expect(await response.text()).toBe('stream')
})

it('drops connection-level headers the Host wrote for its own transport', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('body', { headers: {
    'transfer-encoding': 'chunked', connection: 'keep-alive', 'keep-alive': 'timeout=5', trailer: 'x', te: 'trailers',
    'content-type': 'text/plain', 'cache-control': 'no-cache', etag: '"1"',
  } }))
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(new Request('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'session=owned')
  for (const name of ['transfer-encoding', 'connection', 'keep-alive', 'trailer', 'te']) expect(response.headers.get(name)).toBeNull()
  expect(response.headers.get('content-type')).toBe('text/plain')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  expect(response.headers.get('etag')).toBe('"1"')
})

it('relays the immutable cache header of plugin bundles and caches them only when a cache is supplied', async () => {
  const immutable = 'public, max-age=31536000, immutable'
  const fetch = vi.fn().mockImplementation(async () => new Response('js', { headers: { 'cache-control': immutable } }))
  vi.stubGlobal('fetch', fetch)
  const root = await mkdtemp(join(tmpdir(), 'desktop-combos-'))
  roots.push(root)
  const combos = new PluginComboCache(join(root, 'combos'))
  const bundle = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(bundle.headers.get('cache-control')).toBe(immutable)
  const chunk = await forwardWebRequest(new Request('dsh-app://app/plugins/a/client.x.js?rev=1'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(chunk.headers.get('cache-control')).toBe(immutable)
  const asset = await forwardWebRequest(new Request('dsh-app://app/api/plugins/list'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(asset.headers.get('cache-control')).toBe(immutable)
  // A revision keyed cache hit answers without contacting the Host again; another revision or a
  // non-immutable route forwards afresh.
  expect(fetch).toHaveBeenCalledTimes(3)
  const hit = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(await hit.text()).toBe('js')
  const revision = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=2'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(await revision.text()).toBe('js')
  const uncached = new Response('page', { status: 200, headers: { 'cache-control': 'no-cache' } })
  fetch.mockResolvedValueOnce(uncached)
  const page = await forwardWebRequest(new Request('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(await page.text()).toBe('page')
  expect(fetch).toHaveBeenCalledTimes(5)
  // A non-immutable route forwards on every request; the mocked Host answers afresh each time.
  const repeat = await forwardWebRequest(new Request('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'c', combos)
  expect(await repeat.text()).toBe('js')
  expect(fetch).toHaveBeenCalledTimes(6)
  // Without a cache every request forwards.
  const bare = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c')
  expect(await bare.text()).toBe('js')
  expect(fetch).toHaveBeenCalledTimes(7)
})

it('serves an immutable plugin bundle from the disk cache of another launch', async () => {
  const immutable = 'public, max-age=31536000, immutable'
  const fetch = vi.fn().mockImplementation(async () => new Response('js', {
    headers: { 'cache-control': immutable, etag: '"r1"' },
  }))
  vi.stubGlobal('fetch', fetch)
  const root = await mkdtemp(join(tmpdir(), 'desktop-combos-'))
  roots.push(root)
  const directory = join(root, 'combos')
  const url = 'dsh-app://app/plugins/??a/client.js&rev=1'
  const first = new PluginComboCache(directory)
  await forwardWebRequest(new Request(url), 'http://127.0.0.1:1234/', 'c', first)
  const second = new PluginComboCache(directory)
  const served = await forwardWebRequest(new Request(url), 'http://127.0.0.1:1234/', 'c', second)
  expect(served.headers.get('etag')).toBe('"r1"')
  expect(served.headers.get('cache-control')).toBe(immutable)
  expect(await served.text()).toBe('js')
  expect(fetch).toHaveBeenCalledTimes(1)
  // A corrupted disk entry reads as a miss and is removed instead of served.
  const { readdir, rm } = await import('node:fs/promises')
  for (const file of await readdir(directory)) await rm(join(directory, file))
  const broken = new PluginComboCache(directory)
  const missed = await forwardWebRequest(new Request(url), 'http://127.0.0.1:1234/', 'c', broken)
  expect(await missed.text()).toBe('js')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('refuses another page origin without forwarding its request', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(new Request('dsh-app://app/api/read', { headers: { origin: 'https://other.example' } }), 'http://127.0.0.1:1234/', 'session=owned')
  expect(response.status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it('removes only legacy Host authentication cookies for the Host hostname', async () => {
  const removed: [string, string][] = []
  const cookies = {
    get: vi.fn(async () => [{ name: 'dsh-auth-old' }, { name: 'other-app' }, { name: 'dsh-auth-older' }]),
    remove: vi.fn(async (url: string, name: string) => { removed.push([url, name]) }),
  }
  await removeLegacyHostCookies(cookies, 'http://127.0.0.1:1234/?token=secret')
  expect(cookies.get).toHaveBeenCalledExactlyOnceWith({ url: 'http://127.0.0.1:1234' })
  expect(removed).toEqual([['http://127.0.0.1:1234', 'dsh-auth-old'], ['http://127.0.0.1:1234', 'dsh-auth-older']])
})
