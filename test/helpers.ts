import type {
  FilterEcho,
  MediaSearchEnvelope,
} from '../src/components/search-drawer/media-search.js'
import type { ProviderResult } from '../src/types.js'

export const SERVER_URL = 'http://media-test.local'
export const API_BASE = `${SERVER_URL}/api`

export const makeResult = (
  id: string,
  overrides: Partial<ProviderResult> = {}
): ProviderResult => ({
  id,
  alt: `result-${id}`,
  color: '#abcdef',
  height: 400,
  width: 600,
  urls: {
    view: `https://cdn.example/${id}/view.jpg`,
    original: `https://cdn.example/${id}/original.jpg`,
    download: `https://cdn.example/${id}/download.jpg`,
  },
  attribution: {
    name: `Author ${id}`,
    link: `https://example.com/author/${id}`,
  },
  ...overrides,
})

export type ParsedMediaUrl = {
  provider: string
  mode: 'featured' | 'search'
  params: URLSearchParams
  path: string
}

export const parseMediaUrl = (url: string): ParsedMediaUrl => {
  const parsed = new URL(url)
  const segments = parsed.pathname.split('/').filter(Boolean)
  // /api/providers/:provider/:mode
  const provider = segments[segments.length - 2] ?? ''
  const mode = segments[segments.length - 1] === 'featured' ? 'featured' : 'search'

  return { provider, mode, params: parsed.searchParams, path: parsed.pathname }
}

/** Builds the echo the real endpoint would derive from the request. */
export const echoForUrl = (url: string): FilterEcho => {
  const { provider, params } = parseMediaUrl(url)

  return {
    provider,
    mediaType: params.get('media') === 'video' ? 'video' : 'image',
    page: Number(params.get('page') ?? 1),
  }
}

export const mediaEnvelope = (
  images: ProviderResult[],
  url: string,
  extra: { totalPages?: number | null; echo?: FilterEcho } = {}
): MediaSearchEnvelope => ({
  data: {
    images,
    totalPages: extra.totalPages ?? null,
    echo: extra.echo ?? echoForUrl(url),
  },
  error: null,
})

export const providersEnvelope = (keys: Array<{ key: string; name?: string }>) => ({
  data: keys.map(({ key, name }) => ({ key, name: name ?? key })),
  error: null,
})

export class Deferred<T> {
  promise: Promise<T>
  resolve!: (value: T | PromiseLike<T>) => void
  reject!: (reason?: unknown) => void

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
  }
}

export type TransportRequest = {
  url: string
  signal: AbortSignal
  deferred: Deferred<unknown>
}

/**
 * Injectable fetchJson transport whose responses are controlled by the test.
 * Unlike a real fetch it does not reject when the signal aborts, which lets
 * tests simulate an old response arriving after a newer request started.
 */
export class ControlledTransport {
  readonly requests: TransportRequest[] = []

  fetchJson = (url: string, signal: AbortSignal): Promise<unknown> => {
    const deferred = new Deferred<unknown>()
    this.requests.push({ url, signal, deferred })

    return deferred.promise
  }

  get last(): TransportRequest {
    const request = this.requests[this.requests.length - 1]

    if (!request) {
      throw new Error('No requests were made')
    }

    return request
  }

  resolveLast(value: unknown): void {
    this.last.deferred.resolve(value)
  }

  resolveAt(index: number, value: unknown): void {
    const request = this.requests[index]

    if (!request) {
      throw new Error(`Request ${index} does not exist`)
    }

    request.deferred.resolve(value)
  }

  rejectAt(index: number, error: unknown): void {
    const request = this.requests[index]

    if (!request) {
      throw new Error(`Request ${index} does not exist`)
    }

    request.deferred.reject(error)
  }

  /** All media (non `/providers`) requests in initiation order. */
  get mediaRequests(): TransportRequest[] {
    return this.requests.filter(
      (request) => request.url.includes('/providers/') && !request.url.endsWith('/providers')
    )
  }
}

/** Polls a predicate until it holds or the timeout elapses. */
export const waitForState = async <T>(
  getState: () => T,
  predicate: (state: T) => boolean,
  timeout = 5000
): Promise<T> => {
  const start = Date.now()

  while (Date.now() - start < timeout) {
    const state = getState()

    if (predicate(state)) {
      return state
    }

    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  throw new Error(`waitForState timed out; last state: ${JSON.stringify(getState())}`)
}

export const abortedError = (): Error => {
  return new DOMException('The operation was aborted.', 'AbortError')
}
