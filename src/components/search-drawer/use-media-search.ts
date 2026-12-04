import { useEffect, useRef, useSyncExternalStore } from 'react'
import { toast } from '@payloadcms/ui'

import { fetchCache } from '../../utils/fetchCache.js'
import { MediaSearchController, type MediaSearchState } from './media-search.js'

export type UseMediaSearchResult = {
  state: MediaSearchState
  controller: MediaSearchController
}

/**
 * Binds the framework-agnostic {@link MediaSearchController} to the React
 * lifecycle of the search drawer. The controller owns all request ordering
 * and filter state; the component only renders `state` and forwards events.
 */
export const useMediaSearch = (serverURL: string, api: string): UseMediaSearchResult => {
  const controllerRef = useRef<MediaSearchController | null>(null)

  if (controllerRef.current === null) {
    controllerRef.current = new MediaSearchController({
      apiBase: `${serverURL}${api}`,
      fetchJson: (url, signal) => fetchCache(url, signal),
      onError: (message) => {
        toast.error(message)
      },
    })
  }

  const controller = controllerRef.current

  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useEffect(() => {
    void controller.loadProviders()

    return () => {
      controller.dispose()
    }
  }, [controller])

  return { state, controller }
}
