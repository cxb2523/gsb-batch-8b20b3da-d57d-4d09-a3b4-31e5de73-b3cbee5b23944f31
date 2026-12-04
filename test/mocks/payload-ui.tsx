import React from 'react'
import { vi } from 'vitest'

/**
 * Minimal, controllable stand-in for @payloadcms/ui used by the drawer
 * component tests. The real Payload components require a full admin
 * context; these native controls preserve the same onChange contract.
 */

export const toastError = vi.fn()
export const toastSuccess = vi.fn()

export const toast = {
  error: toastError,
  success: toastSuccess,
}

type MockSelectProps = {
  options?: Array<{ label: string; value: string }>
  value?: { label?: string; value?: string } | { label: string; value: string } | null
  onChange?: (option: { label: string; value: string } | null) => void
  placeholder?: string
  isClearable?: boolean
  className?: string
}

export const Select = ({
  options = [],
  value,
  onChange,
  placeholder,
  isClearable,
  className,
}: MockSelectProps) => {
  const current = value?.value ?? ''
  const label =
    placeholder ||
    (typeof className === 'string' && className.includes('mediaToggle') ? 'Media type' : 'Provider')

  return (
    <select
      aria-label={label}
      className={className}
      data-testid="payload-select"
      onChange={(event) => {
        const raw = event.target.value

        if (raw === '') {
          onChange?.(null)

          return
        }

        const option = options.find((entry) => String(entry.value) === raw)

        onChange?.(option ?? null)
      }}
      value={current === null || current === undefined ? '' : String(current)}
    >
      {isClearable && <option value="">{placeholder ?? 'Clear'}</option>}
      {options.map((option) => (
        <option key={String(option.value)} value={String(option.value)}>
          {option.label}
        </option>
      ))}
    </select>
  )
}

type MockPaginationProps = {
  page: number
  totalPages: number
  hasNextPage?: boolean
  hasPrevPage?: boolean
  onChange?: (page: number) => void
}

export const Pagination = ({
  page,
  totalPages,
  hasNextPage,
  hasPrevPage,
  onChange,
}: MockPaginationProps) => {
  return (
    <nav aria-label="Pagination" data-testid="pagination">
      <span data-testid="page-info">
        {page}/{totalPages}
      </span>
      <button disabled={!hasPrevPage} onClick={() => onChange?.(page - 1)} type="button">
        Previous
      </button>
      <button disabled={!hasNextPage} onClick={() => onChange?.(page + 1)} type="button">
        Next
      </button>
    </nav>
  )
}

export const ListSearchFilter = ({
  label,
  onSearchChange,
}: {
  label?: string
  onSearchChange?: (value: string) => void
}) => (
  <input
    aria-label={label}
    data-testid="search-filter"
    onChange={(event) => onSearchChange?.(event.target.value)}
    type="text"
  />
)

export const Button = ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button type="button" {...rest}>
    {children}
  </button>
)

export const LinkIcon = () => <svg aria-hidden="true" data-testid="link-icon" />

export const Tooltip = ({ children }: { children?: React.ReactNode }) => <>{children}</>
