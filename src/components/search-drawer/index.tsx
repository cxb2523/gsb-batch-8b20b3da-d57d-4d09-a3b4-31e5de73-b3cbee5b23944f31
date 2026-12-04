'use client'

import React, { Fragment, useRef } from 'react'
import { ListSearchFilter, Pagination, Select, toast } from '@payloadcms/ui'

import {
  type MediaAttribution,
  type MediaOption,
  MediaOptions,
  type ProviderOption,
  type ProviderResult,
} from '../../types.js'
import { Connection } from './connection.js'
import { OpenverseFilters } from './filters/openverse.js'
import { PexelsFilters } from './filters/pexels.js'
import { PixabayFilters } from './filters/pixabay.js'
import { UnsplashFilters } from './filters/unsplash.js'
import { ImageCard } from './media/image.js'
import { VideoCard } from './media/video.js'
import { getSupportedMediaTypes } from './media-search.js'
import { useMediaSearch } from './use-media-search.js'
import './style.css'

const baseClass = 'search-media'

export type Props = {
  serverURL: string
  api: string
  onSelect: (value: string, attribution: MediaAttribution) => void
}

export const SearchDrawer = (props: Props) => {
  const { serverURL, api, onSelect } = props

  const { state, controller } = useMediaSearch(serverURL, api)

  const {
    providers: options,
    provider,
    mediaType,
    filters,
    items: media,
    currentPage,
    totalPages,
    loading,
  } = state

  const selecting = useRef(false)

  const mediaOptions = MediaOptions.filter((option) => {
    return getSupportedMediaTypes(filters?.provider ?? provider?.value).includes(option.value)
  })

  const selectMedia = async (data: ProviderResult) => {
    if (!provider || selecting.current || !data.urls.original) {
      return
    }

    selecting.current = true

    try {
      if (provider.value === 'unsplash') {
        const url = data.urls.downloadLocation

        if (!url) {
          throw new Error('Unsplash download tracking URL is missing.')
        }

        const response = await fetch(`${serverURL}${api}/providers/unsplash/track-download`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url }),
        })

        if (!response.ok) {
          const json = await response.json()

          throw new Error(json.error || 'Download tracking failed. Please retry.')
        }
      }

      onSelect(data.urls.original, {
        ...data.attribution,
        provider: provider.value,
        id: String(data.id),
        originalUrl: data.urls.original,
      })
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : 'Unable to select media.')
    } finally {
      selecting.current = false
    }
  }

  const renderMedia = (data: ProviderResult) => {
    return (
      <Fragment key={data.id}>
        {mediaType === 'video' ? (
          <VideoCard baseClass={baseClass} data={data} onSelect={selectMedia} />
        ) : (
          <ImageCard baseClass={baseClass} data={data} onSelect={selectMedia} />
        )}
      </Fragment>
    )
  }

  return (
    <div className={baseClass}>
      <div className={`${baseClass}__fields`}>
        <ListSearchFilter
          label="Search media"
          onSearchChange={(search) => {
            controller.setQuery(search)
          }}
        />

        <Select
          className={`${baseClass}__mediaToggle`}
          isClearable={false}
          isCreatable={false}
          isSearchable={false}
          onChange={(option) => {
            const next = (option as MediaOption | null)?.value

            if (next === 'image' || next === 'video') {
              controller.selectMediaType(next)
            }
          }}
          options={mediaOptions}
          value={{
            label: mediaType === 'image' ? 'Images' : 'Videos',
            value: mediaType,
          }}
        />

        <Select
          className={`${baseClass}__options`}
          isClearable={false}
          isCreatable={false}
          isSearchable={false}
          onChange={(option) => {
            controller.selectProvider(option as ProviderOption)
          }}
          options={options}
          value={provider as ProviderOption}
        />
      </div>

      {filters?.provider === 'openverse' && (
        <>
          <OpenverseFilters
            baseClass={baseClass}
            filters={filters}
            setFilters={(action) => controller.setFilters(action)}
          />

          <Connection
            endpoint={`${serverURL}${api}/providers/openverse`}
            onConnected={() => {
              controller.reload()
            }}
          />
        </>
      )}

      {filters?.provider === 'pexels' && (
        <PexelsFilters
          baseClass={baseClass}
          filters={filters}
          mediaType={mediaType}
          setFilters={(action) => controller.setFilters(action)}
        />
      )}

      {filters?.provider === 'pixabay' && (
        <PixabayFilters
          baseClass={baseClass}
          filters={filters}
          mediaType={mediaType}
          setFilters={(action) => controller.setFilters(action)}
        />
      )}

      {filters?.provider === 'unsplash' && (
        <UnsplashFilters
          baseClass={baseClass}
          filters={filters}
          setFilters={(action) => controller.setFilters(action)}
        />
      )}

      {loading && <div className={`${baseClass}__loading`}>Loading media...</div>}

      {!loading && media?.length === 0 && (
        <div className={`${baseClass}__noResults`}>No media found</div>
      )}

      {!loading && media && media?.length > 0 && (
        <>
          <div className={`${baseClass}__results`}>{media.map(renderMedia)}</div>

          {currentPage && totalPages && totalPages > 1 && (
            <div className={`${baseClass}__pagination`}>
              <Pagination
                hasNextPage={currentPage < totalPages}
                hasPrevPage={currentPage > 1}
                nextPage={currentPage < totalPages ? currentPage + 1 : undefined}
                numberOfNeighbors={3}
                onChange={(page) => {
                  controller.goToPage(page)
                }}
                page={currentPage}
                prevPage={currentPage > 1 ? currentPage - 1 : undefined}
                totalPages={totalPages}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}
