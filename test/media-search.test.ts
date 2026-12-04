import { describe, expect, it, vi } from 'vitest'

import {
  buildMediaPath,
  echoMatchesSnapshot,
  getSupportedMediaTypes,
  MediaSearchController,
  type RequestSnapshot,
} from '../src/components/search-drawer/media-search.js'
import type { ProviderFilters } from '../src/types.js'
import {
  API_BASE,
  abortedError,
  ControlledTransport,
  makeResult,
  mediaEnvelope,
  parseMediaUrl,
  providersEnvelope,
  waitForState,
} from './helpers.js'

const pexelsFilters = (options: ProviderFilters['options'] = {}): ProviderFilters => ({
  provider: 'pexels',
  options,
})

const snapshot = (overrides: Partial<RequestSnapshot> = {}): RequestSnapshot => ({
  provider: 'pexels',
  mediaType: 'image',
  page: 1,
  query: '',
  mode: 'featured',
  filters: pexelsFilters(),
  ...overrides,
})

describe('provider media capabilities', () => {
  it('treats unsplash and openverse as image-only and keeps pexels/pixabay dual-type', () => {
    expect(getSupportedMediaTypes('unsplash')).toEqual(['image'])
    expect(getSupportedMediaTypes('openverse')).toEqual(['image'])
    expect(getSupportedMediaTypes('pexels')).toEqual(['image', 'video'])
    expect(getSupportedMediaTypes('pixabay')).toEqual(['image', 'video'])
    expect(getSupportedMediaTypes(null)).toEqual(['image', 'video'])
  })
})

describe('buildMediaPath uses the captured snapshot', () => {
  it('builds the featured path with provider filters and no page/query', () => {
    const path = buildMediaPath(
      snapshot({
        mode: 'featured',
        filters: pexelsFilters({ orientation: 'landscape', color: 'blue', size: 'large' }),
      })
    )

    expect(path).toBe('featured?color=blue&orientation=landscape&size=large')
  })

  it('adds media=video only for video snapshots', () => {
    const imagePath = buildMediaPath(snapshot({ mode: 'search', query: 'cats', page: 2 }))
    expect(imagePath).toContain('query=cats')
    expect(imagePath).toContain('page=2')
    expect(imagePath).not.toContain('media=video')

    const videoPath = buildMediaPath(
      snapshot({ mode: 'search', query: 'cats', page: 3, mediaType: 'video' })
    )
    expect(videoPath).toContain('media=video')
    expect(videoPath).toContain('page=3')
  })

  it('builds provider-specific parameters for pixabay and unsplash', () => {
    const pixabay = buildMediaPath(
      snapshot({
        provider: 'pixabay',
        filters: {
          provider: 'pixabay',
          options: {
            category: 'animals',
            colors: 'red',
            image_type: 'photo',
            order: 'latest',
            orientation: 'vertical',
          },
        },
      })
    )
    expect(pixabay).toContain('category=animals')
    expect(pixabay).toContain('colors=red')
    expect(pixabay).toContain('image_type=photo')
    expect(pixabay).toContain('order=latest')
    expect(pixabay).toContain('orientation=vertical')

    const unsplash = buildMediaPath(
      snapshot({
        provider: 'unsplash',
        filters: { provider: 'unsplash', options: { color: 'black', orientation: 'squarish' } },
      })
    )
    expect(unsplash).toBe('featured?color=black&orientation=squarish')

    const openverse = buildMediaPath(
      snapshot({
        provider: 'openverse',
        filters: { provider: 'openverse', options: { usage: 'commercial' } },
      })
    )
    expect(openverse).toBe('featured?usage=commercial')
  })
})

describe('echoMatchesSnapshot', () => {
  const request = snapshot({ provider: 'pexels', mediaType: 'image', page: 2 })

  it('accepts a matching echo and tolerates a missing echo', () => {
    expect(echoMatchesSnapshot(undefined, request)).toBe(true)
    expect(echoMatchesSnapshot({ provider: 'pexels', mediaType: 'image', page: 2 }, request)).toBe(
      true
    )
  })

  it('rejects echoes for another provider, media type or page', () => {
    expect(echoMatchesSnapshot({ provider: 'pixabay', mediaType: 'image', page: 2 }, request)).toBe(
      false
    )
    expect(echoMatchesSnapshot({ provider: 'pexels', mediaType: 'video', page: 2 }, request)).toBe(
      false
    )
    expect(echoMatchesSnapshot({ provider: 'pexels', mediaType: 'image', page: 3 }, request)).toBe(
      false
    )
  })
})

describe('MediaSearchController', () => {
  const createController = (transport: ControlledTransport, onError = vi.fn()) => {
    return new MediaSearchController({ apiBase: API_BASE, fetchJson: transport.fetchJson, onError })
  }

  const initPexels = async (transport: ControlledTransport, controller: MediaSearchController) => {
    controller.selectProvider({ label: 'Pexels', value: 'pexels' })
    const request = transport.last
    transport.resolveLast(mediaEnvelope([makeResult('init-pexels')], request.url))

    await waitForState(
      () => controller.getSnapshot(),
      (state) => state.loading === false && state.items?.[0]?.id === 'init-pexels'
    )
  }

  it('loads providers, selects the first one and renders the featured results', async () => {
    const transport = new ControlledTransport()
    const onError = vi.fn()
    const controller = createController(transport, onError)

    const loadPromise = controller.loadProviders()

    // /providers request is first.
    await waitForState(
      () => transport.requests.length,
      (n) => n >= 1
    )
    transport.resolveLast(
      providersEnvelope([
        { key: 'pexels', name: 'Pexels' },
        { key: 'pixabay', name: 'Pixabay' },
      ])
    )

    await loadPromise

    // Selecting the first provider launches the featured request.
    await waitForState(
      () => controller.getSnapshot().loading,
      (loading) => loading === true
    )

    const featuredRequest = transport.mediaRequests[0]
    expect(featuredRequest.url).toBe(`${API_BASE}/providers/pexels/featured`)

    transport.resolveLast(mediaEnvelope([makeResult('p1'), makeResult('p2')], featuredRequest.url))

    const state = await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false && s.items !== null
    )

    expect(state.providers.map((p) => p.value)).toEqual(['pexels', 'pixabay'])
    expect(state.provider?.value).toBe('pexels')
    expect(state.items?.map((item) => item.id)).toEqual(['p1', 'p2'])
    expect(state.currentPage).toBe(1)
    expect(state.totalPages).toBeNull()
    expect(onError).not.toHaveBeenCalled()
  })

  it('keeps results and page consistent after filter and pagination changes', async () => {
    const transport = new ControlledTransport()
    const controller = createController(transport)

    await initPexels(transport, controller)

    // Free-text search → page 1 of search with total pages from the server.
    controller.setQuery('nature')
    let request = transport.last
    expect(parseMediaUrl(request.url).mode).toBe('search')
    expect(request.url).toContain('query=nature')
    expect(request.url).toContain('page=1')

    transport.resolveLast(
      mediaEnvelope([makeResult('search-page1-a'), makeResult('search-page1-b')], request.url, {
        totalPages: 5,
      })
    )

    let state = await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false && s.currentPage === 1 && s.totalPages === 5
    )
    expect(state.items?.map((item) => item.id)).toEqual(['search-page1-a', 'search-page1-b'])

    // Pagination to page 3 must request page 3 on the same snapshot.
    controller.goToPage(3)
    request = transport.last
    expect(request.url).toContain('page=3')
    expect(request.url).toContain('query=nature')

    // The pager highlights the requested page immediately while loading.
    expect(controller.getSnapshot().currentPage).toBe(3)
    expect(controller.getSnapshot().items).toBeNull()
    expect(controller.getSnapshot().loading).toBe(true)

    transport.resolveLast(
      mediaEnvelope([makeResult('search-page3')], request.url, { totalPages: 5 })
    )

    state = await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false && s.currentPage === 3
    )
    expect(state.items?.map((item) => item.id)).toEqual(['search-page3'])
    expect(state.totalPages).toBe(5)

    // Changing a provider-specific filter resets to page 1 and clears results.
    controller.setFilters((previous) => ({
      ...(previous as ProviderFilters),
      options: { ...(previous as ProviderFilters['options']), orientation: 'landscape' },
    }))

    request = transport.last
    expect(request.url).toContain('orientation=landscape')
    expect(request.url).toContain('page=1')

    expect(controller.getSnapshot().currentPage).toBe(1)
    expect(controller.getSnapshot().items).toBeNull()

    transport.resolveLast(
      mediaEnvelope([makeResult('filtered-landscape')], request.url, { totalPages: 2 })
    )

    state = await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false && s.currentPage === 1 && s.totalPages === 2
    )
    expect(state.items?.map((item) => item.id)).toEqual(['filtered-landscape'])
  })

  it('discards an old response that resolves after the newer request', async () => {
    const transport = new ControlledTransport()
    const onError = vi.fn()
    const controller = createController(transport, onError)

    await initPexels(transport, controller)

    // Request A: pexels image search page 1 ("cats").
    controller.setQuery('cats')
    const requestA = transport.last
    expect(requestA.url).toContain('query=cats')

    // Request B supersedes A: different query ("dogs"), same provider/type/page.
    controller.setQuery('dogs')
    const requestB = transport.last
    expect(requestB).not.toBe(requestA)

    // Newest response lands first.
    transport.resolveAt(
      transport.requests.indexOf(requestB),
      mediaEnvelope([makeResult('dogs-result')], requestB.url)
    )

    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.items?.some((i) => i.id === 'dogs-result')
    )

    // The stale response arrives late (transport ignores the abort signal).
    transport.resolveAt(
      transport.requests.indexOf(requestA),
      mediaEnvelope([makeResult('cats-stale')], requestA.url)
    )

    // Give the discarded continuation a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 20))

    const state = controller.getSnapshot()
    expect(state.items?.map((item) => item.id)).toEqual(['dogs-result'])
    expect(state.currentPage).toBe(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('discards a response whose echo does not match the current snapshot', async () => {
    const transport = new ControlledTransport()
    const onError = vi.fn()
    const controller = createController(transport, onError)

    controller.selectProvider({ label: 'Pexels', value: 'pexels' })
    const request = transport.last

    // A cached / reordered payload carrying a pixabay echo for this request.
    transport.resolveLast(
      mediaEnvelope([makeResult('wrong-provider')], request.url, {
        echo: { provider: 'pixabay', mediaType: 'image', page: 1 },
      })
    )

    await new Promise((resolve) => setTimeout(resolve, 20))

    const state = controller.getSnapshot()
    expect(state.items).toBeNull()
    expect(state.loading).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it('never reports errors for aborted or superseded requests', async () => {
    const transport = new ControlledTransport()
    const onError = vi.fn()
    const controller = createController(transport, onError)

    await initPexels(transport, controller)

    // First request is cancelled by the next filter change.
    controller.setQuery('first')
    const requestA = transport.last

    controller.setQuery('second')
    const requestB = transport.last

    // The aborted request rejects with an AbortError (like fetch does).
    transport.rejectAt(transport.requests.indexOf(requestA), abortedError())

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onError).not.toHaveBeenCalled()

    // Unmount/dispose while the newest request is still pending.
    controller.dispose()
    transport.rejectAt(transport.requests.indexOf(requestB), abortedError())

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onError).not.toHaveBeenCalled()
  })

  it('surfaces errors from the latest request only', async () => {
    const transport = new ControlledTransport()
    const onError = vi.fn()
    const controller = createController(transport, onError)

    await initPexels(transport, controller)

    controller.setQuery('boom')
    const request = transport.last

    transport.rejectAt(transport.requests.indexOf(request), new Error('Provider request failed.'))

    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false
    )

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith('Provider request failed.')
  })

  it('clears provider-specific filters and forces image when switching to an image-only provider', async () => {
    const transport = new ControlledTransport()
    const controller = createController(transport)

    // Start on pexels with video + a provider-specific colour filter.
    controller.selectProvider({ label: 'Pexels', value: 'pexels' })
    transport.resolveLast(mediaEnvelope([makeResult('pexels-img')], transport.last.url))
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false
    )

    controller.selectMediaType('video')
    let request = transport.last
    expect(request.url).toContain('media=video')
    transport.resolveLast(
      mediaEnvelope([makeResult('pexels-video')], request.url, {
        echo: { provider: 'pexels', mediaType: 'video', page: 1 },
      })
    )
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.mediaType === 'video'
    )

    controller.setFilters((previous) => ({
      provider: 'pexels',
      options: { color: 'blue' },
    }))
    request = transport.last
    expect(request.url).toContain('color=blue')
    transport.resolveLast(
      mediaEnvelope([makeResult('pexels-blue-video')], request.url, {
        echo: { provider: 'pexels', mediaType: 'video', page: 1 },
      })
    )
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.items?.[0]?.id === 'pexels-blue-video'
    )

    // Switch to Unsplash (image-only): type corrected and options wiped.
    controller.selectProvider({ label: 'Unsplash', value: 'unsplash' })
    request = transport.last

    expect(controller.getSnapshot().mediaType).toBe('image')
    expect(controller.getSnapshot().filters).toEqual({ provider: 'unsplash', options: {} })
    expect(request.url).toContain('/providers/unsplash/featured')
    expect(request.url).not.toContain('media=video')
    expect(request.url).not.toContain('color=blue')

    transport.resolveLast(
      mediaEnvelope([makeResult('unsplash-img')], request.url, {
        echo: { provider: 'unsplash', mediaType: 'image', page: 1 },
      })
    )

    const state = await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false && s.items?.[0]?.id === 'unsplash-img'
    )
    expect(state.mediaType).toBe('image')
    expect(state.filters).toEqual({ provider: 'unsplash', options: {} })

    // Switching to Openverse from a video-capable state also corrects type.
    controller.selectProvider({ label: 'Pexels', value: 'pexels' })
    transport.resolveLast(mediaEnvelope([makeResult('pexels-again')], transport.last.url))
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.items?.[0]?.id === 'pexels-again'
    )

    controller.selectMediaType('video')
    transport.resolveLast(
      mediaEnvelope([makeResult('pexels-v2')], transport.last.url, {
        echo: { provider: 'pexels', mediaType: 'video', page: 1 },
      })
    )
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.mediaType === 'video'
    )

    controller.selectProvider({ label: 'Openverse', value: 'openverse' })
    expect(controller.getSnapshot().mediaType).toBe('image')
    expect(controller.getSnapshot().filters?.provider).toBe('openverse')
    expect(transport.last.url).not.toContain('media=video')
  })

  it('captures the pagination snapshot at initiation time', async () => {
    const transport = new ControlledTransport()
    const controller = createController(transport)

    controller.selectProvider({ label: 'Pexels', value: 'pexels' })
    transport.resolveLast(mediaEnvelope([makeResult('a')], transport.last.url))
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.loading === false
    )

    controller.setQuery('nature')
    transport.resolveLast(mediaEnvelope([makeResult('b')], transport.last.url, { totalPages: 9 }))
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.totalPages === 9
    )

    // Start a page-3 request with landscape orientation...
    controller.setFilters(() => ({ provider: 'pexels', options: { orientation: 'landscape' } }))
    transport.resolveLast(mediaEnvelope([makeResult('c')], transport.last.url, { totalPages: 4 }))
    await waitForState(
      () => controller.getSnapshot(),
      (s) => s.totalPages === 4
    )

    controller.goToPage(3)
    const pageRequest = transport.last
    expect(pageRequest.url).toContain('page=3')
    expect(pageRequest.url).toContain('orientation=landscape')

    // A later filter change must not rewrite the already-captured page request.
    controller.setFilters(() => ({ provider: 'pexels', options: { orientation: 'portrait' } }))
    const filterRequest = transport.last

    expect(pageRequest.url).toContain('orientation=landscape')
    expect(pageRequest.url).toContain('page=3')
    expect(filterRequest.url).toContain('orientation=portrait')
    expect(filterRequest.url).toContain('page=1')
  })
})
