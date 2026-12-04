// @vitest-environment jsdom

import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SearchDrawer } from '../src/components/search-drawer/index.js'
import {
  abortedError,
  Deferred,
  echoForUrl,
  makeResult,
  mediaEnvelope,
  parseMediaUrl,
  providersEnvelope,
} from './helpers.js'
import { toastError } from './mocks/payload-ui.js'

vi.mock('@payloadcms/ui', async () => {
  return await import('./mocks/payload-ui.js')
})

const SERVER_URL = 'http://drawer-test.local'
const API = '/api'
const API_BASE = `${SERVER_URL}${API}`

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

type GateCall = {
  url: string
  deferred: Deferred<Response>
}

/** Fetch stand-in where every call returns a manually controlled deferred. */
class FetchGate {
  readonly calls: GateCall[] = []
  readonly fetchMock = vi.fn((input: RequestInfo | URL) => {
    const deferred = new Deferred<Response>()
    this.calls.push({ url: String(input), deferred })

    return deferred.promise
  })

  resolve(call: GateCall, body: unknown, status = 200): void {
    call.deferred.resolve(jsonResponse(body, status))
  }

  reject(call: GateCall, error: unknown): void {
    call.deferred.reject(error)
  }

  byUrlPart(part: string): GateCall {
    const call = this.calls.find((entry) => entry.url.includes(part))

    if (!call) {
      throw new Error(
        `No fetch call matching ${part}; calls: ${this.calls.map((c) => c.url).join('\n')}`
      )
    }

    return call
  }

  callAt(index: number): GateCall {
    const call = this.calls[index]

    if (!call) {
      throw new Error(`Fetch call ${index} does not exist; calls: ${this.calls.length}`)
    }

    return call
  }

  async waitForCallCount(count: number): Promise<GateCall[]> {
    await waitFor(() => expect(this.calls.length).toBeGreaterThanOrEqual(count))

    return this.calls
  }
}

/** Smart local router that echoes the request, like the real backend does. */
const createAutoFetch = (
  providerKeys: Array<{ key: string; name: string }> = [
    { key: 'pexels', name: 'Pexels' },
    { key: 'pixabay', name: 'Pixabay' },
    { key: 'unsplash', name: 'Unsplash' },
  ]
) => {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)

    if (url === `${API_BASE}/providers`) {
      return jsonResponse(providersEnvelope(providerKeys))
    }

    if (url.includes('/providers/openverse/status')) {
      return jsonResponse({ data: { status: 'configured', canConnect: false }, error: null })
    }

    const parsed = parseMediaUrl(url)
    const page = Number(parsed.params.get('page') ?? 1)
    const query = parsed.params.get('query') ?? ''
    const media = parsed.params.get('media') === 'video' ? 'video' : 'image'
    const signatureKeys = [
      'color',
      'colors',
      'orientation',
      'size',
      'category',
      'image_type',
      'order',
      'usage',
    ]
    const signature =
      signatureKeys
        .map((key) => parsed.params.get(key))
        .filter(Boolean)
        .join('-') || 'default'

    const items = [0, 1, 2].map((index) =>
      makeResult(
        `${parsed.provider}-${media}-${parsed.mode}-p${page}-q${query || 'none'}-${signature}-${index}`
      )
    )

    return jsonResponse(
      mediaEnvelope(items, url, {
        totalPages: parsed.mode === 'search' ? 3 : null,
        echo: echoForUrl(url),
      })
    )
  })
}

const renderDrawer = () => {
  const onSelect = vi.fn()

  const utils = render(<SearchDrawer api={API} onSelect={onSelect} serverURL={SERVER_URL} />)

  return { onSelect, ...utils }
}

const mediaSelect = () => screen.getByLabelText('Media type') as HTMLSelectElement
const providerSelect = () => screen.getByLabelText('Provider') as HTMLSelectElement
const pageInfo = () => screen.getByTestId('page-info')

beforeEach(() => {
  toastError.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SearchDrawer race-safe filtering', () => {
  it('clears old results and shows loading immediately on filter change', async () => {
    const gate = new FetchGate()
    globalThis.fetch = gate.fetchMock as unknown as typeof fetch

    renderDrawer()

    // Providers call first; the initial featured call is launched only after
    // the providers response is processed.
    await gate.waitForCallCount(1)
    gate.resolve(gate.callAt(0), providersEnvelope([{ key: 'pexels', name: 'Pexels' }]))
    await waitFor(() => expect(providerSelect().value).toBe('pexels'))
    await gate.waitForCallCount(2)

    const featuredCall = gate.callAt(1)
    gate.resolve(featuredCall, mediaEnvelope([makeResult('initial-card')], featuredCall.url))
    await screen.findByAltText('result-initial-card')

    // Changing the search query must synchronously clear the grid and load.
    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'cats' } })

    expect(screen.getByText('Loading media...')).not.toBeNull()
    expect(screen.queryByAltText('result-initial-card')).toBeNull()

    const searchCall = gate.byUrlPart('query=cats')
    gate.resolve(
      searchCall,
      mediaEnvelope([makeResult('cats-card')], searchCall.url, { totalPages: 1 })
    )

    await screen.findByAltText('result-cats-card')
    await waitFor(() => expect(screen.queryByText('Loading media...')).toBeNull())
  })

  it('shows the correct results and page after switching filters and paging', async () => {
    globalThis.fetch = createAutoFetch() as unknown as typeof fetch

    renderDrawer()

    // Initial provider is the first configured one: Pexels featured images.
    await screen.findByAltText('result-pexels-image-featured-p1-qnone-default-0')
    expect(providerSelect().value).toBe('pexels')
    expect(mediaSelect().value).toBe('image')

    // Search "nature" → page 1 with three total pages.
    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'nature' } })
    await screen.findByAltText('result-pexels-image-search-p1-qnature-default-0')
    await waitFor(() => expect(pageInfo().textContent).toBe('1/3'))

    // Go to page 2 via the mocked pagination control.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByAltText('result-pexels-image-search-p2-qnature-default-0')
    await waitFor(() => expect(pageInfo().textContent).toBe('2/3'))

    const pageTwoCall = (globalThis.fetch as ReturnType<typeof createAutoFetch>).mock.calls
      .map((call) => String(call[0]))
      .find((url) => url.includes('page=2'))
    expect(pageTwoCall).toContain('query=nature')

    // Apply a provider-specific filter (colour) → back to page 1, new results.
    fireEvent.change(screen.getByLabelText('Colour'), { target: { value: 'blue' } })
    await screen.findByAltText('result-pexels-image-search-p1-qnature-blue-0')
    await waitFor(() => expect(pageInfo().textContent).toBe('1/3'))

    const colourCall = (globalThis.fetch as ReturnType<typeof createAutoFetch>).mock.calls
      .map((call) => String(call[0]))
      .find((url) => url.includes('color=blue'))
    expect(colourCall).toContain('page=1')
    expect(colourCall).toContain('query=nature')

    // The stale page-2 cards must be gone.
    expect(screen.queryByAltText('result-pexels-image-search-p2-qnature-default-0')).toBeNull()
  })

  it('drops an old response that returns after the newer request', async () => {
    const gate = new FetchGate()
    globalThis.fetch = gate.fetchMock as unknown as typeof fetch

    renderDrawer()

    await gate.waitForCallCount(1)
    gate.resolve(
      gate.callAt(0),
      providersEnvelope([
        { key: 'pexels', name: 'Pexels' },
        { key: 'pixabay', name: 'Pixabay' },
      ])
    )
    await waitFor(() => expect(providerSelect().value).toBe('pexels'))
    await gate.waitForCallCount(2)

    const initialCall = gate.callAt(1)
    gate.resolve(initialCall, mediaEnvelope([makeResult('initial-pexels')], initialCall.url))
    await screen.findByAltText('result-initial-pexels')

    // Two rapid searches: cats first, dogs second.
    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'cats' } })
    const catsCall = gate.byUrlPart('query=cats')

    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'dogs' } })
    const dogsCall = gate.byUrlPart('query=dogs')

    // Newest response resolves first.
    gate.resolve(dogsCall, mediaEnvelope([makeResult('dogs-result')], dogsCall.url))
    await screen.findByAltText('result-dogs-result')

    // The old request settles late (its signal was aborted; fetchCache also
    // guards after json, but the controller sequence guard is the backstop).
    gate.resolve(catsCall, mediaEnvelope([makeResult('cats-stale')], catsCall.url))

    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(screen.getByAltText('result-dogs-result')).not.toBeNull()
    expect(screen.queryByAltText('result-cats-stale')).toBeNull()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('does not toast when a request is cancelled by a newer filter change or unmount', async () => {
    const gate = new FetchGate()
    globalThis.fetch = gate.fetchMock as unknown as typeof fetch

    const { unmount } = renderDrawer()

    await gate.waitForCallCount(1)
    gate.resolve(gate.callAt(0), providersEnvelope([{ key: 'pexels', name: 'Pexels' }]))
    await waitFor(() => expect(providerSelect().value).toBe('pexels'))
    await gate.waitForCallCount(2)

    const baseCall = gate.callAt(1)
    gate.resolve(baseCall, mediaEnvelope([makeResult('base')], baseCall.url))
    await screen.findByAltText('result-base')

    // First search is cancelled by the second.
    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'first' } })
    const firstCall = gate.byUrlPart('query=first')

    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'second' } })
    const secondCall = gate.byUrlPart('query=second')

    gate.reject(firstCall, abortedError())

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(toastError).not.toHaveBeenCalled()

    gate.resolve(secondCall, mediaEnvelope([makeResult('second-result')], secondCall.url))
    await screen.findByAltText('result-second-result')
    expect(toastError).not.toHaveBeenCalled()

    // A pending request at unmount is cancelled as well.
    fireEvent.change(screen.getByTestId('search-filter'), { target: { value: 'third' } })
    const thirdCall = gate.byUrlPart('query=third')

    unmount()
    gate.reject(thirdCall, abortedError())

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('toasts a genuine failure from the latest request', async () => {
    const gate = new FetchGate()
    globalThis.fetch = gate.fetchMock as unknown as typeof fetch

    renderDrawer()

    await gate.waitForCallCount(1)
    gate.resolve(gate.callAt(0), providersEnvelope([{ key: 'pexels', name: 'Pexels' }]))
    await waitFor(() => expect(providerSelect().value).toBe('pexels'))
    await gate.waitForCallCount(2)

    gate.reject(gate.callAt(1), new Error('Provider request failed.'))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Provider request failed.'))
  })

  it('corrects the media type and option list when switching to an image-only provider', async () => {
    globalThis.fetch = createAutoFetch([
      { key: 'pexels', name: 'Pexels' },
      { key: 'unsplash', name: 'Unsplash' },
    ]) as unknown as typeof fetch

    renderDrawer()

    await screen.findByAltText('result-pexels-image-featured-p1-qnone-default-0')

    const typeSelect = mediaSelect()
    expect(typeSelect.value).toBe('image')
    expect(
      within(typeSelect)
        .getAllByRole('option')
        .map((o) => o.value)
    ).toEqual(['image', 'video'])

    // Set a Pexels-specific colour filter while still on images.
    fireEvent.change(screen.getByLabelText('Colour'), { target: { value: 'blue' } })
    await screen.findByAltText('result-pexels-image-featured-p1-qnone-blue-0')

    // Switch to video: the type select offers both and the request uses media=video.
    // The previously chosen Pexels colour value is still part of the snapshot
    // (the backend ignores image-only filters for video). Video cards render a
    // <video> rather than an <img>, so assert on the attribution text.
    fireEvent.change(typeSelect, { target: { value: 'video' } })
    await screen.findByText('Author pexels-video-featured-p1-qnone-blue-0')
    await waitFor(() => expect(mediaSelect().value).toBe('video'))

    const videoElement = document.querySelector('video') as HTMLVideoElement | null
    expect(videoElement?.getAttribute('src')).toContain('pexels-video-featured-p1-qnone-blue-0')

    const videoCall = (globalThis.fetch as ReturnType<typeof createAutoFetch>).mock.calls
      .map((call) => String(call[0]))
      .find((url) => url.includes('/providers/pexels/featured') && url.includes('media=video'))
    expect(videoCall).toBeDefined()

    // Switch to Unsplash (image-only): type forced back to image, options collapse.
    fireEvent.change(providerSelect(), { target: { value: 'unsplash' } })

    await waitFor(() => expect(mediaSelect().value).toBe('image'))
    const typeOptions = within(mediaSelect()).getAllByRole('option')
    expect(typeOptions).toHaveLength(1)
    expect(typeOptions[0]?.value).toBe('image')
    expect(typeOptions[0]?.textContent).toBe('Images')

    // Provider-specific filters were reset: Unsplash colour select is empty and
    // the Pexels Size select is gone.
    const unsplashColour = screen.getByLabelText('Colour') as HTMLSelectElement
    expect(unsplashColour.value).toBe('')
    expect(screen.queryByLabelText('Size')).toBeNull()

    // The Unsplash request carries no video flag and no stale Pexels colour.
    const unsplashCall = (globalThis.fetch as ReturnType<typeof createAutoFetch>).mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes('/providers/unsplash/'))
      .pop()
    expect(unsplashCall).toContain('/providers/unsplash/featured')
    expect(unsplashCall).not.toContain('media=video')
    expect(unsplashCall).not.toContain('color=blue')

    await screen.findByAltText('result-unsplash-image-featured-p1-qnone-default-0')
  })
})
