import { afterEach, describe, expect, it } from 'vitest'
import { Miniflare } from 'miniflare'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BASE_ENV, FALLBACK_BASE_URL, FORGEJO_BASE_URL } from './fixtures.js'

const workers = []
const tempDirectories = []
const rootPath = fileURLToPath(new URL('..', import.meta.url))
const workerScript = await readFile(join(rootPath, 'index.js'), 'utf8')

async function createRuntime({ outboundService, persistencePath } = {}) {
  if (!persistencePath) {
    persistencePath = await mkdtemp(join(tmpdir(), 'actions-url-worker-'))
    tempDirectories.push(persistencePath)
  }
  const mf = new Miniflare({
    resourcePersistencePath: persistencePath,
    workers: [
      {
        config: {
          name: 'actions-url-worker',
          compatibilityDate: '2026-07-30',
          manifest: {
            mainModule: 'index.js',
            modulesRoot: rootPath,
            modules: {
              'index.js': {
                type: 'esm',
                contents: workerScript,
              },
            },
          },
          env: {
            FORGEJO_BASE_URL: {
              type: 'text',
              value: BASE_ENV.FORGEJO_BASE_URL,
            },
            FALLBACK_BASE_URL: {
              type: 'text',
              value: BASE_ENV.FALLBACK_BASE_URL,
            },
            ACTIONS_CACHE: {
              type: 'kv',
              id: 'actions-cache',
            },
          },
          exports: {},
        },
        dev: {
          rootPath,
          outboundService: {
            type: 'fetcher',
            handler: outboundService,
          },
        },
      },
    ],
  })
  workers.push(mf)
  return mf
}

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.dispose()))
  await Promise.all(
    tempDirectories.splice(0).map((path) => rm(path, { recursive: true })),
  )
})

describe('Actions Worker in Miniflare', () => {
  it.each([
    ['HEAD', 302],
    ['POST', 307],
  ])('returns %s %s with an empty body', async (method, status) => {
    const mf = await createRuntime({
      outboundService: async () => new Response(null, { status: 404 }),
    })

    const response = await mf.dispatchFetch(
      'https://worker.example.com/actions/checkout',
      {
        method,
        body: method === 'POST' ? 'action output' : undefined,
        redirect: 'manual',
      },
    )

    expect(response.status).toBe(status)
    expect(response.headers.get('location')).toBe(
      `${FALLBACK_BASE_URL}/actions/checkout`,
    )
    expect(await response.text()).toBe('')
  })

  it('redirects with an upstream request that carries no client credentials', async () => {
    const upstreamRequests = []
    const mf = await createRuntime({
      outboundService: async (request) => {
        upstreamRequests.push(request)
        return new Response('{}', { status: 200 })
      },
    })

    const response = await mf.dispatchFetch(
      'https://worker.example.com/actions/checkout/info/refs?service=git-upload-pack',
      {
        redirect: 'manual',
        headers: {
          Cookie: 'session=must-not-leak',
          'User-Agent': 'must-not-reach-api/client',
          'X-Client-Header': 'must-not-reach-api',
        },
      },
    )

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      `${FORGEJO_BASE_URL}/actions/checkout/info/refs?service=git-upload-pack`,
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(upstreamRequests).toHaveLength(1)
    expect(upstreamRequests[0].url).toBe(
      `${FORGEJO_BASE_URL}/api/v1/repos/actions/checkout`,
    )
    expect(upstreamRequests[0].headers.get('cookie')).toBeNull()
    expect(upstreamRequests[0].headers.get('authorization')).toBeNull()
    expect(upstreamRequests[0].headers.get('user-agent')).not.toBe(
      'must-not-reach-api/client',
    )
    expect(upstreamRequests[0].headers.get('x-client-header')).toBeNull()
    expect(upstreamRequests[0].headers.get('accept')).toBe('application/json')
  })

  it('persists discovery results in KV and reuses them across runtime restarts', async () => {
    let upstreamRequests = 0
    const outboundService = async () => {
      upstreamRequests += 1
      return new Response(null, { status: 404 })
    }
    const firstPersist = await mkdtemp(join(tmpdir(), 'actions-url-worker-'))
    tempDirectories.push(firstPersist)
    const firstRuntime = await createRuntime({
      outboundService,
      persistencePath: firstPersist,
    })

    await firstRuntime.dispatchFetch(
      'https://worker.example.com/actions/checkout',
      { redirect: 'manual' },
    )
    const cache = await firstRuntime.getKVNamespace('ACTIONS_CACHE')
    expect(await cache.get('repo:v1:actions/checkout', 'json')).toMatchObject({
      upstream: 'fallback',
      retryAt: 0,
    })
    await firstRuntime.dispose()
    workers.splice(workers.indexOf(firstRuntime), 1)

    const secondRuntime = await createRuntime({
      outboundService,
      persistencePath: firstPersist,
    })
    const response = await secondRuntime.dispatchFetch(
      'https://worker.example.com/actions/checkout',
      { redirect: 'manual' },
    )

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      `${FALLBACK_BASE_URL}/actions/checkout`,
    )
    expect(upstreamRequests).toBe(1)
  })
})
