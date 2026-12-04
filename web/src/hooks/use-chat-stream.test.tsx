// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatDetail, SendMessagePayload, StreamEvent } from '@/types/chat'

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  getChat: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/stream-client', () => ({ streamChat: mocks.streamChat }))
vi.mock('@/lib/api-client', () => ({
  api: { chats: { get: mocks.getChat } },
  queryKeys: { chat: (id: string) => ['chat', id] },
}))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))

// Animation frames under manual control, so a test decides exactly when a
// buffered flush would land.
const raf = vi.hoisted(() => {
  const callbacks = new Map<number, FrameRequestCallback>()
  let nextId = 0
  return { callbacks, nextId }
})

vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
  raf.nextId += 1
  raf.callbacks.set(raf.nextId, callback)
  return raf.nextId
})
vi.stubGlobal('cancelAnimationFrame', (id: number) => {
  raf.callbacks.delete(id)
})

function runQueuedFrames(): void {
  const queued = [...raf.callbacks.values()]
  raf.callbacks.clear()
  for (const callback of queued) callback(0)
}

import { useChatStream } from '@/hooks/use-chat-stream'

function detail(chatId: string): ChatDetail {
  return {
    id: chatId,
    title: 'Test',
    model: 'test-model',
    pinned: false,
    archived: false,
    folderId: null,
    shareId: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    messageCount: 0,
    systemPrompt: null,
    messages: [],
  }
}

/** A stream that emits meta + one delta, then blocks until it is aborted. */
function streamThatHangsUntilAborted(text: string) {
  return async function* (
    _payload: SendMessagePayload,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    yield {
      type: 'meta',
      chatId: 'chat-1',
      title: 'Test',
      userMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
    }
    yield { type: 'delta', text }
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted', 'AbortError')),
      )
    })
  }
}

let queryClient: QueryClient
let invalidate: ReturnType<typeof vi.spyOn>

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  raf.callbacks.clear()
  queryClient = new QueryClient()
  invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  mocks.getChat.mockImplementation(async (chatId: string) => detail(chatId))
})

describe('useChatStream stop', () => {
  it('drops unflushed tokens and queued frames, returns to idle, and refreshes authoritative data', async () => {
    mocks.streamChat.mockImplementation(streamThatHangsUntilAborted('buffered tail'))

    const { result } = renderHook(
      () => useChatStream({ chatId: 'chat-1', initialData: detail('chat-1') }),
      { wrapper },
    )

    await act(async () => {
      result.current.send('hi')
    })
    await waitFor(() => expect(result.current.status).toBe('streaming'))

    // The delta is still sitting in the buffer, its flush queued as a frame.
    expect(raf.callbacks.size).toBe(1)
    expect(
      result.current.messages.find((message) => message.id === 'assistant-1')?.content,
    ).toBe('')

    await act(async () => {
      result.current.stop()
    })

    // Back to idle immediately, with an authoritative refresh triggered.
    expect(result.current.status).toBe('idle')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chat', 'chat-1'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chats'] })

    // The stopped turn's queued frame was discarded, not flushed late.
    await waitFor(() => expect(raf.callbacks.size).toBe(0))
    act(runQueuedFrames)
    expect(
      result.current.messages.find((message) => message.id === 'assistant-1')?.content,
    ).toBe('')

    // A user stop is not an error.
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
  })
})

describe('useChatStream across a chat switch', () => {
  it('never lets the old stream write into the newly opened chat', async () => {
    mocks.streamChat.mockImplementation(streamThatHangsUntilAborted('OLD-STREAM-TAIL'))

    const { result, rerender } = renderHook(
      ({ chatId }) => useChatStream({ chatId, initialData: detail(chatId) }),
      { initialProps: { chatId: 'chat-1' }, wrapper },
    )

    await act(async () => {
      result.current.send('hi')
    })
    await waitFor(() => expect(result.current.status).toBe('streaming'))

    // Switch chats while the old stream still holds a buffered delta.
    rerender({ chatId: 'chat-2' })

    await waitFor(() => expect(result.current.status).toBe('idle'))
    await waitFor(() =>
      expect(result.current.messages).toEqual(detail('chat-2').messages),
    )

    // Nothing the old stream queued may land in the new chat.
    act(runQueuedFrames)
    expect(
      result.current.messages.some((message) => message.content.includes('OLD-STREAM-TAIL')),
    ).toBe(false)

    // The old chat still gets its authoritative refresh (partial answer saved
    // server-side), and the hook is ready for a turn in the new chat.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chat', 'chat-1'] })
    expect(result.current.isBusy).toBe(false)
  })
})
