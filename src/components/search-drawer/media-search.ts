import type {
  MediaType,
  ProviderFilters,
  ProviderKey,
  ProviderOption,
  ProviderResult,
} from '../../types.js'

/**
 * Providers that only expose image search. Switching to one of these must
 * force the media type back to `image` and collapse the type options.
 */
export const IMAGE_ONLY_PROVIDERS: readonly ProviderKey[] = ['unsplash', 'openverse']

export const isImageOnlyProvider = (provider: ProviderKey | string | null | undefined): boolean => {
  return (
    typeof provider === 'string' && (IMAGE_ONLY_PROVIDERS as readonly string[]).includes(provider)
  )
}

export const getSupportedMediaTypes = (
  provider: ProviderKey | string | null | undefined
): MediaType[] => {
  return isImageOnlyProvider(provider) ? ['image'] : ['image', 'video']
}

export const createEmptyFilters = (provider: ProviderKey): ProviderFilters => {
  switch (provider) {
    case 'unsplash':
      return { provider: 'unsplash', options: {} }
    case 'pexels':
      return { provider: 'pexels', options: {} }
    case 'pixabay':
      return { provider: 'pixabay', options: {} }
    case 'openverse':
      return { provider: 'openverse', options: {} }
  }
}

/**
 * The filter echo returned by the search/featured endpoints. It is the
 * contract the drawer uses to reject responses that do not belong to the
 * currently requested provider / media type / page.
 */
export type FilterEcho = {
  provider?: string
  mediaType?: string
  page?: number
}

export type MediaSearchData = {
  images?: ProviderResult[]
  totalPages?: number | null
  totalImages?: number | null
  echo?: FilterEcho
}

export type MediaSearchEnvelope = {
  // The `/providers` endpoint returns an array while media endpoints return
  // a {@link MediaSearchData} object; callers narrow `data` per operation.
  data?: unknown
  error?: string | null
}

/**
 * Immutable snapshot of everything a request was initiated with. Pagination
 * and filter requests build their URL from this snapshot, never from the
 * render-time state, so a fast follow-up change cannot mutate an in-flight
 * request.
 */
export type RequestSnapshot = {
  provider: ProviderKey
  mediaType: MediaType
  page: number
  query: string
  mode: 'featured' | 'search'
  filters: ProviderFilters
}

export type MediaSearchState = {
  providers: ProviderOption[]
  provider: ProviderOption | null
  mediaType: MediaType
  filters: ProviderFilters | null
  query: string
  items: ProviderResult[] | null
  currentPage: number
  totalPages: number | null
  loading: boolean
  providersLoading: boolean
}

export type FetchJson = (url: string, signal: AbortSignal) => Promise<unknown>

export type MediaSearchControllerOptions = {
  /** Root API base, e.g. `https://example.com/api`. */
  apiBase: string
  fetchJson: FetchJson
  onError?: (message: string) => void
}

export const initialMediaSearchState: MediaSearchState = {
  providers: [],
  provider: null,
  mediaType: 'image',
  filters: null,
  query: '',
  items: null,
  currentPage: 1,
  totalPages: null,
  loading: true,
  providersLoading: true,
}

/**
 * Builds the request path (including query string) from a request snapshot.
 * This mirrors the endpoint contract: `featured` for the default browse view
 * and `search` for queries / explicit pages.
 */
export const buildMediaPath = (snapshot: RequestSnapshot): string => {
  const params = new URLSearchParams()

  if (snapshot.mode === 'search') {
    params.set('query', snapshot.query)
    params.set('page', String(snapshot.page))
  }

  const { mediaType, filters } = snapshot

  switch (filters.provider) {
    case 'openverse': {
      const { usage } = filters.options

      if (usage) {
        params.set('usage', usage)
      }

      break
    }

    case 'unsplash': {
      const { color, orientation } = filters.options

      if (color) {
        params.set('color', color)
      }

      if (orientation) {
        params.set('orientation', orientation)
      }

      break
    }

    case 'pexels': {
      const { color, orientation, size } = filters.options

      if (color) {
        params.set('color', color)
      }

      if (orientation) {
        params.set('orientation', orientation)
      }

      if (size) {
        params.set('size', size)
      }

      if (mediaType === 'video') {
        params.set('media', 'video')
      }

      break
    }

    case 'pixabay': {
      const { category, image_type, order, orientation, colors } = filters.options

      if (category) {
        params.set('category', category)
      }

      if (image_type) {
        params.set('image_type', image_type)
      }

      if (order) {
        params.set('order', order)
      }

      if (orientation) {
        params.set('orientation', orientation)
      }

      if (colors) {
        params.set('colors', colors)
      }

      if (mediaType === 'video') {
        params.set('media', 'video')
      }

      break
    }
  }

  const queryString = params.toString()

  if (snapshot.mode === 'featured') {
    return queryString ? `featured?${queryString}` : 'featured'
  }

  return `search?${queryString}`
}

/**
 * Validates the server echo against the snapshot the request was launched
 * with. A missing echo is tolerated (older backend / mocked responses); a
 * present but inconsistent echo means the response belongs to another
 * provider, media type or page and must be discarded.
 */
export const echoMatchesSnapshot = (
  echo: FilterEcho | undefined,
  snapshot: RequestSnapshot
): boolean => {
  if (!echo) {
    return true
  }

  if (echo.provider !== undefined && echo.provider !== snapshot.provider) {
    return false
  }

  if (echo.mediaType !== undefined && echo.mediaType !== snapshot.mediaType) {
    return false
  }

  if (echo.page !== undefined && Number(echo.page) !== snapshot.page) {
    return false
  }

  return true
}

const normalizeErrorMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message
  }

  return 'Something went wrong.'
}

/**
 * Framework-agnostic state machine for the media search drawer.
 *
 * Guarantees:
 * - Every filter change synchronously clears the previous results and flips
 *   the drawer into the loading state before a new request is started.
 * - Requests carry an immutable snapshot; URLs are derived from it.
 * - Only the latest request (monotonic sequence + live AbortController) may
 *   commit items, total pages and current page.
 * - Responses whose filter echo does not match the request snapshot are
 *   dropped.
 * - Aborted / superseded requests fail silently.
 */
export class MediaSearchController {
  private state: MediaSearchState = initialMediaSearchState

  private readonly listeners = new Set<() => void>()

  private requestSequence = 0

  private activeController: AbortController | null = null

  private providersController: AbortController | null = null

  constructor(private readonly options: MediaSearchControllerOptions) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)

    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): MediaSearchState => {
    return this.state
  }

  private setState(patch: Partial<MediaSearchState>): void {
    this.state = { ...this.state, ...patch }

    for (const listener of this.listeners) {
      listener()
    }
  }

  private reportError(error: unknown): void {
    this.options.onError?.(normalizeErrorMessage(error))
  }

  /** Aborts every in-flight request (used on drawer unmount). */
  dispose(): void {
    this.activeController?.abort()
    this.activeController = null
    this.providersController?.abort()
    this.providersController = null
  }

  /** Loads the configured provider list and selects the first available one. */
  async loadProviders(): Promise<void> {
    this.providersController?.abort()

    const controller = new AbortController()
    this.providersController = controller

    this.setState({ providersLoading: true })

    try {
      const envelope = (await this.options.fetchJson(
        `${this.options.apiBase}/providers`,
        controller.signal
      )) as MediaSearchEnvelope

      if (controller.signal.aborted || this.providersController !== controller) {
        return
      }

      if (envelope?.error) {
        this.setState({ providersLoading: false, loading: false })
        this.options.onError?.(envelope.error)

        return
      }

      const rawProviders = Array.isArray(envelope.data)
        ? (envelope.data as Array<{ name?: unknown; key?: unknown }>)
        : []

      const providers: ProviderOption[] = rawProviders.flatMap((provider) => {
        const key = typeof provider.key === 'string' ? provider.key : undefined
        const name = typeof provider.name === 'string' ? provider.name : key

        if (key !== 'unsplash' && key !== 'pexels' && key !== 'pixabay' && key !== 'openverse') {
          return []
        }

        return [{ label: name ?? key, value: key }]
      })

      this.setState({ providers, providersLoading: false })

      const initial = providers[0]

      if (!initial) {
        this.setState({ loading: false })

        return
      }

      this.selectProvider(initial)
    } catch (error) {
      if (controller.signal.aborted || this.providersController !== controller) {
        return
      }

      this.setState({ providersLoading: false, loading: false })
      this.reportError(error)
    }
  }

  /**
   * Switches the active provider. Provider-specific filter values are reset
   * and image-only providers force the media type back to `image`.
   */
  selectProvider(provider: ProviderOption): void {
    const key = provider.value

    const mediaType: MediaType = isImageOnlyProvider(key) ? 'image' : this.state.mediaType
    const filters = createEmptyFilters(key)

    this.applyChange({ provider, mediaType, filters, page: 1 })
  }

  /** Switches between image and video (where the provider supports it). */
  selectMediaType(mediaType: MediaType): void {
    if (
      this.state.provider &&
      mediaType === 'video' &&
      isImageOnlyProvider(this.state.provider.value)
    ) {
      // Defensive: the UI never offers video for image-only providers.
      return
    }

    // Remember the preference even if the provider list is still loading;
    // selectProvider applies the image-only correction when the first
    // provider is chosen.
    this.setState({ mediaType })

    if (this.state.provider && this.state.filters) {
      this.applyChange({ mediaType, page: 1 })
    }
  }

  /**
   * Applies a provider-specific filter update. Accepts the same updater shape
   * as React's `setState` so the existing filter components can pass their
   * `setFilters` straight through.
   */
  setFilters(
    action: ProviderFilters | null | ((previous: ProviderFilters | null) => ProviderFilters | null)
  ): void {
    const previous = this.state.filters
    const next = typeof action === 'function' ? action(previous) : action

    if (!next || !this.state.provider || next.provider !== this.state.provider.value) {
      return
    }

    this.applyChange({ filters: next, page: 1 })
  }

  /** Updates the free-text search query. */
  setQuery(query: string): void {
    if (query === this.state.query) {
      return
    }

    // Store the text even before a provider/filters exist so it is not lost
    // when the initial provider list finishes loading.
    this.setState({ query })

    if (this.state.provider && this.state.filters) {
      this.applyChange({ query, page: 1 })
    }
  }

  /** Navigates to an explicit page of the current search result set. */
  goToPage(page: number): void {
    const { provider, filters, mediaType, query } = this.state

    if (!provider || !filters) {
      return
    }

    if (!Number.isInteger(page) || page < 1) {
      return
    }

    this.beginLoading(page)

    this.startRequest({
      provider: provider.value,
      mediaType,
      page,
      query,
      mode: 'search',
      filters,
    })
  }

  /** Re-runs the current snapshot (e.g. after an Openverse connection). */
  reload(): void {
    const { provider, filters, query } = this.state

    if (!provider || !filters) {
      return
    }

    const hasQuery = query.trim().length > 0

    this.applyChange({ page: 1, mode: hasQuery ? 'search' : 'featured' })
  }

  private beginLoading(currentPage: number): void {
    this.setState({
      loading: true,
      items: null,
      totalPages: null,
      currentPage,
    })
  }

  /**
   * Applies a filter-related change: clears stale results immediately, enters
   * the loading state and launches a request built from the next snapshot.
   */
  private applyChange(change: {
    provider?: ProviderOption
    mediaType?: MediaType
    filters?: ProviderFilters
    query?: string
    page: number
    mode?: 'featured' | 'search'
  }): void {
    const provider = change.provider ?? this.state.provider
    const mediaType = change.mediaType ?? this.state.mediaType
    const filters = change.filters ?? this.state.filters
    const query = change.query ?? this.state.query

    if (!provider || !filters) {
      return
    }

    const mode: 'featured' | 'search' =
      change.mode ?? (query.trim().length > 0 ? 'search' : 'featured')

    this.setState({
      provider,
      mediaType,
      filters,
      query,
      loading: true,
      items: null,
      totalPages: null,
      currentPage: change.page,
    })

    this.startRequest({
      provider: provider.value,
      mediaType,
      page: change.page,
      query,
      mode,
      filters,
    })
  }

  private startRequest(snapshot: RequestSnapshot): void {
    this.activeController?.abort()

    const controller = new AbortController()
    this.activeController = controller

    const requestId = ++this.requestSequence
    const path = buildMediaPath(snapshot)
    const url = `${this.options.apiBase}/providers/${snapshot.provider}/${path}`

    void this.executeRequest(requestId, controller, snapshot, url)
  }

  private isLatestRequest(requestId: number, controller: AbortController): boolean {
    return (
      requestId === this.requestSequence &&
      this.activeController === controller &&
      !controller.signal.aborted
    )
  }

  private async executeRequest(
    requestId: number,
    controller: AbortController,
    snapshot: RequestSnapshot,
    url: string
  ): Promise<void> {
    let envelope: MediaSearchEnvelope

    try {
      envelope = (await this.options.fetchJson(url, controller.signal)) as MediaSearchEnvelope
    } catch (error) {
      // Cancelled or superseded requests must never surface an error toast.
      if (!this.isLatestRequest(requestId, controller)) {
        return
      }

      this.setState({ loading: false })
      this.reportError(error)

      return
    }

    if (!this.isLatestRequest(requestId, controller)) {
      return
    }

    if (envelope?.error) {
      this.setState({ loading: false })
      this.options.onError?.(envelope.error)

      return
    }

    const data = envelope?.data as MediaSearchData | undefined

    // Echo mismatch (stale cache, reordered response, wrong provider) → drop.
    if (!echoMatchesSnapshot(data?.echo, snapshot)) {
      this.setState({ loading: false })

      return
    }

    this.setState({
      items: data && Array.isArray(data.images) ? data.images : [],
      totalPages: data && typeof data.totalPages === 'number' ? data.totalPages : null,
      currentPage: snapshot.page,
      loading: false,
    })
  }
}
