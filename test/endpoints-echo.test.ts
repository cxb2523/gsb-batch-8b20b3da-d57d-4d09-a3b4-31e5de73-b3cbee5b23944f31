import type { Endpoint } from 'payload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createProviders } from '../src/endpoints/index.js'

type Handler = NonNullable<Endpoint['handler']>

type MockReq = {
  query: Record<string, unknown>
  routeParams: Record<string, string>
  user: { id: string; collection: string }
  payload: Record<string, unknown>
  headers: Headers
}

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })

/**
 * Routes upstream provider API calls to locally crafted responses. No real
 * provider network is touched.
 */
const installProviderFetch = () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))

    if (url.origin === 'https://api.pexels.com') {
      if (url.pathname.startsWith('/videos/search') || url.pathname.startsWith('/videos/popular')) {
        return jsonResponse({
          videos: [
            {
              id: 9001,
              duration: 12,
              height: 1080,
              width: 1920,
              url: 'https://videos.example/9001',
              user: { id: 7, name: 'Video Author', url: 'https://pexels.example/u/7' },
              video_files: [
                {
                  id: 1,
                  file_type: 'video/mp4',
                  quality: 'hd',
                  link: 'https://cdn.example/9001.mp4',
                  width: 1920,
                  height: 1080,
                  fps: 30,
                },
              ],
              video_pictures: [{ id: 1, nr: 1, picture: 'https://cdn.example/9001-poster.jpg' }],
              image: 'https://cdn.example/9001-poster.jpg',
            },
          ],
          page: Number(url.searchParams.get('page') ?? 1),
          per_page: 24,
          total_results: 48,
          url: 'https://pexels.example/videos/9001',
        })
      }

      return jsonResponse({
        photos: [
          {
            id: 1001,
            alt: 'Pexels photo',
            avg_color: '#123456',
            height: 400,
            width: 600,
            photographer: 'Photo Author',
            photographer_url: 'https://pexels.example/p/1',
            src: {
              medium: 'https://cdn.example/1001-m.jpg',
              original: 'https://cdn.example/1001-o.jpg',
            },
            url: 'https://pexels.example/photos/1001',
          },
        ],
        page: 1,
        per_page: 24,
        total_results: 48,
      })
    }

    if (url.origin === 'https://api.unsplash.com') {
      return jsonResponse({
        results: [
          {
            id: 'unsplash-1',
            alt_description: 'Unsplash photo',
            color: '#ffffff',
            height: 500,
            width: 800,
            likes: 3,
            links: {
              html: 'https://unsplash.example/photos/unsplash-1',
              download: 'https://unsplash.example/photos/unsplash-1/download',
              download_location: 'https://api.unsplash.com/photos/unsplash-1/download',
            },
            urls: {
              thumb: 'https://images.example/unsplash-1-t.jpg',
              full: 'https://images.example/unsplash-1-full.jpg',
            },
            user: {
              name: 'Unsplash Author',
              links: { html: 'https://unsplash.example/u/a' },
              profile_image: {
                small: 'https://images.example/a-s.jpg',
                medium: 'https://images.example/a-m.jpg',
                large: 'https://images.example/a-l.jpg',
              },
            },
          },
        ],
        total: 120,
        total_pages: 5,
      })
    }

    if (url.origin === 'https://pixabay.com') {
      if (url.pathname.startsWith('/api/videos')) {
        return jsonResponse({
          hits: [
            {
              id: 5001,
              comments: 1,
              downloads: 2,
              likes: 9,
              views: 100,
              duration: 8,
              tags: 'nature cat',
              type: 'video',
              user: 'Pixabay VideoUser',
              user_id: 42,
              userImageURL: 'https://cdn.example/user.jpg',
              pageURL: 'https://pixabay.example/videos/5001',
              videos: {
                large: {
                  height: 1080,
                  size: 1000,
                  thumbnail: 'https://cdn.example/5001-t.jpg',
                  url: 'https://cdn.example/5001-l.mp4',
                  width: 1920,
                },
                medium: {
                  height: 720,
                  size: 500,
                  thumbnail: 'https://cdn.example/5001-t.jpg',
                  url: 'https://cdn.example/5001-m.mp4',
                  width: 1280,
                },
                small: {
                  height: 360,
                  size: 200,
                  thumbnail: 'https://cdn.example/5001-t.jpg',
                  url: 'https://cdn.example/5001-s.mp4',
                  width: 640,
                },
                tiny: {
                  height: 180,
                  size: 100,
                  thumbnail: 'https://cdn.example/5001-t.jpg',
                  url: 'https://cdn.example/5001-xs.mp4',
                  width: 320,
                },
              },
            },
          ],
          total: 1,
          totalHits: 1,
        })
      }

      return jsonResponse({
        hits: [
          {
            id: 6001,
            imageHeight: 400,
            imageWidth: 600,
            imageURL: 'https://cdn.example/6001-o.jpg',
            largeImageURL: 'https://cdn.example/6001-l.jpg',
            webformatURL: 'https://cdn.example/6001-w.jpg',
            likes: 5,
            user: 'PixabayUser',
            user_id: 7,
            userImageURL: 'https://cdn.example/pix-user.jpg',
            pageURL: 'https://pixabay.example/photos/6001',
          },
        ],
        total: 1,
        totalHits: 1,
      })
    }

    throw new Error(`Unexpected upstream fetch in test: ${url.toString()}`)
  })

  return fetchMock
}

const createReq = (query: Record<string, unknown>, provider: string): MockReq => ({
  query,
  routeParams: { provider },
  user: { id: 'user-1', collection: 'users' },
  payload: { config: { admin: { user: 'users' } } },
  headers: new Headers(),
})

const setupEndpoints = (options: { openverse?: boolean } = {}) => {
  const endpoints = createProviders({
    access: (() => true) as never,
    keys: {
      pexels: 'pexels-test-key',
      pixabay: 'pixabay-test-key',
      unsplash: 'unsplash-test-key',
    },
    ...(options.openverse ? { openverse: {} } : {}),
  })

  const find = (path: string): Handler => {
    const endpoint = endpoints.find((entry) => entry.path === path)

    if (!endpoint?.handler) {
      throw new Error(`Endpoint ${path} not found`)
    }

    return endpoint.handler as Handler
  }

  return {
    search: find('/providers/:provider/search'),
    featured: find('/providers/:provider/featured'),
    providers: find('/providers'),
  }
}

describe('backend filter echo', () => {
  let fetchMock: ReturnType<typeof installProviderFetch>
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    originalFetch = globalThis.fetch
    fetchMock = installProviderFetch()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('echoes provider, media type and page for a Pexels video search', async () => {
    const { search } = setupEndpoints()

    const response = await search(
      createReq({ query: 'nature', page: '2', media: 'video' }, 'pexels') as never
    )

    expect(response.status).toBe(200)

    const json = (await response.json()) as {
      data: { images: unknown[]; totalPages: number; echo: unknown }
      error: string | null
    }

    expect(json.error).toBeNull()
    expect(json.data.echo).toEqual({ provider: 'pexels', mediaType: 'video', page: 2 })
    expect(json.data.images).toHaveLength(1)
    expect(json.data.totalPages).toBe(2)

    const upstreamUrl = String(fetchMock.mock.calls[0]?.[0])
    expect(upstreamUrl).toContain('api.pexels.com/videos/search')
    expect(upstreamUrl).toContain('page=2')
  })

  it('echoes image defaults and page 1 for a Pexels filtered featured request', async () => {
    const { featured } = setupEndpoints()

    const response = await featured(createReq({ orientation: 'landscape' }, 'pexels') as never)
    const json = (await response.json()) as { data: { echo: unknown; totalPages: number } }

    expect(json.data.echo).toEqual({ provider: 'pexels', mediaType: 'image', page: 1 })
    expect(json.data.totalPages).toBe(2)

    const upstreamUrl = String(fetchMock.mock.calls[0]?.[0])
    expect(upstreamUrl).toContain('/v1/search')
    expect(upstreamUrl).toContain('orientation=landscape')
  })

  it('echoes the requested page for an Unsplash search', async () => {
    const { search } = setupEndpoints()

    const response = await search(
      createReq({ query: 'mountains', page: '3', color: 'blue' }, 'unsplash') as never
    )
    const json = (await response.json()) as { data: { echo: unknown } }

    expect(json.data.echo).toEqual({ provider: 'unsplash', mediaType: 'image', page: 3 })

    const upstreamUrl = String(fetchMock.mock.calls[0]?.[0])
    expect(upstreamUrl).toContain('api.unsplash.com/search/photos')
    expect(upstreamUrl).toContain('page=3')
    expect(upstreamUrl).toContain('color=blue')
  })

  it('echoes image for a plain Pixabay featured request and video for Pixabay video search', async () => {
    const { featured, search } = setupEndpoints()

    const featuredResponse = await featured(createReq({}, 'pixabay') as never)
    const featuredJson = (await featuredResponse.json()) as { data: { echo: unknown } }
    expect(featuredJson.data.echo).toEqual({ provider: 'pixabay', mediaType: 'image', page: 1 })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('pixabay.com/api/?')

    fetchMock.mockClear()

    const videoResponse = await search(createReq({ page: '1', media: 'video' }, 'pixabay') as never)
    const videoJson = (await videoResponse.json()) as { data: { echo: unknown; images: unknown[] } }
    expect(videoJson.data.echo).toEqual({ provider: 'pixabay', mediaType: 'video', page: 1 })
    expect(videoJson.data.images).toHaveLength(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/videos/')
  })

  it('keeps the existing error contract for invalid pages and rejects Openverse video', async () => {
    const { search } = setupEndpoints()

    const badPage = await search(createReq({ page: '999' }, 'pexels') as never)
    expect(badPage.status).toBe(400)
    const badJson = (await badPage.json()) as { data: null; error: string }
    expect(badJson.data).toBeNull()
    expect(badJson.error).toContain('page')

    const openverse = setupEndpoints({ openverse: true })
    const openverseVideo = await openverse.search(
      createReq({ media: 'video' }, 'openverse') as never
    )
    expect(openverseVideo.status).toBe(400)
    const openverseJson = (await openverseVideo.json()) as { error: string }
    expect(openverseJson.error).toContain('image search only')
  })

  it('returns the configured provider list without echo wrapping', async () => {
    const { providers } = setupEndpoints()

    const response = await providers(createReq({}, '') as never)
    const json = (await response.json()) as { data: Array<{ key: string; name: string }> }

    expect(json.data.map((p) => p.key)).toEqual(['unsplash', 'pexels', 'pixabay'])
  })
})
