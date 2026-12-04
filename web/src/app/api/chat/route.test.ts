// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ProviderError } from '@/lib/llm/types'
import type { StreamEvent } from '@/types/chat'

const mocks = vi.hoisted(() => ({
  streamCompletion: vi.fn(),
  prepareTurn: vi.fn(),
  finalizeAssistantMessage: vi.fn(async () => undefined),
}))

vi.mock('@/lib/llm', () => ({
  backendCredential: async () => 'test-token',
  getChatProvider: () => ({ streamCompletion: mocks.streamCompletion }),
}))

vi.mock('@/server/services/chat-service', () => ({
  prepareTurn: mocks.prepareTurn,
  finalizeAssistantMessage: mocks.finalizeAssistantMessage,
}))

vi.mock('@/server/rate-limit', () => ({ rateLimit: () => ({ ok: true }) }))

// A faithful miniature of the real module: the route's behaviour depends on
// ApiError carrying a code and on toApiError mapping ProviderError through.
vi.mock('@/server/http', async () => {
  const { ProviderError } = await import('@/lib/llm/types')
  class ApiError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message)
    }
  }
  return {
    ApiError,
    requireUser: async () => ({ id: 'user-1', email: '', name: null, image: null }),
    parseBody: async (request: Request, schema: { parse(v: unknown): unknown }) =>
      schema.parse(await request.json()),
    jsonError: (error: { code: string; message: string }) =>
      Response.json({ error: { code: error.code, message: error.message } }, { status: 500 }),
    toApiError: (error: unknown) => {
      if (error instanceof ApiError) return error
      if (error instanceof ProviderError) return new ApiError(error.code, error.message)
      return new ApiError('internal', 'Something went wrong on our end')
    },
  }
})

import { POST } from './route'

const PREPARED = {
  chatId: 'chat-1',
  title: 'New chat',
  userMessage: { id: 'user-1' },
  assistantMessageId: 'assistant-1',
  model: 'test-model',
  providerMessages: [{ role: 'user', content: 'hi' }],
}

function chatRequest(signal?: AbortSignal): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId: 'chat-1', intent: 'send', content: 'hi' }),
    ...(signal ? { signal } : {}),
  })
}

/** Reads `data: {...}` frames off the SSE response one chunk at a time. */
class FrameReader {
  frames: StreamEvent[] = []
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private decoder = new TextDecoder()
  private buffer = ''

  constructor(response: Response) {
    if (!response.body) throw new Error('response has no body')
    this.reader = response.body.getReader()
  }

  private absorb(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    let boundary = this.buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const raw = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      if (raw.startsWith('data: ')) {
        this.frames.push(JSON.parse(raw.slice(6)) as StreamEvent)
      }
      boundary = this.buffer.indexOf('\n\n')
    }
  }

  /** Reads one more chunk; false once the server closes the stream. */
  async next(): Promise<boolean> {
    const { done, value } = await this.reader.read()
    if (value) this.absorb(value)
    return !done
  }

  async drain(): Promise<void> {
    while (await this.next()) {
      /* collect until close */
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.prepareTurn.mockResolvedValue(PREPARED)
})

describe('POST /api/chat stream finalization', () => {
  it('persists the full answer and closes with a done frame on success', async () => {
    mocks.streamCompletion.mockImplementation(async function* () {
      yield 'Full'
      yield ' answer'
    })

    const response = await POST(chatRequest())
    const frames = new FrameReader(response)
    await frames.drain()

    expect(frames.frames.map((frame) => frame.type)).toEqual([
      'meta',
      'delta',
      'delta',
      'done',
    ])
    expect(frames.frames.at(-1)).toEqual({
      type: 'done',
      content: 'Full answer',
      truncated: false,
    })
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledTimes(1)
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledWith({
      messageId: 'assistant-1',
      chatId: 'chat-1',
      content: 'Full answer',
      model: 'test-model',
      truncated: false,
      error: null,
    })
  })

  it('saves the partial answer as truncated with no error and sends no further frames when the client cancels', async () => {
    mocks.streamCompletion.mockImplementation(async function* (request: {
      signal?: AbortSignal
    }) {
      yield 'Hel'
      yield 'lo'
      // A real provider blocks until its signal fires, then raises.
      await new Promise((_, reject) => {
        request.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        )
      })
    })

    const controller = new AbortController()
    const response = await POST(chatRequest(controller.signal))
    const frames = new FrameReader(response)

    // Read up to the second delta, then cancel the way Stop/navigation does.
    while (frames.frames.filter((frame) => frame.type === 'delta').length < 2) {
      expect(await frames.next()).toBe(true)
    }
    controller.abort()
    await frames.drain()

    // No done frame, no error frame, and no deltas after the cancel.
    expect(frames.frames.map((frame) => frame.type)).toEqual(['meta', 'delta', 'delta'])

    // ...but the partial answer is still persisted: truncated, not failed.
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledTimes(1)
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledWith({
      messageId: 'assistant-1',
      chatId: 'chat-1',
      content: 'Hello',
      model: 'test-model',
      truncated: true,
      error: null,
    })
  })

  it('marks the message with the error and emits an error frame when the upstream genuinely fails', async () => {
    mocks.streamCompletion.mockImplementation(async function* () {
      yield 'Partial'
      throw new Error('socket hangup')
    })

    const response = await POST(chatRequest())
    const frames = new FrameReader(response)
    await frames.drain()

    expect(frames.frames.map((frame) => frame.type)).toEqual(['meta', 'delta', 'error'])
    expect(frames.frames.at(-1)).toEqual({
      type: 'error',
      message: 'The model stopped unexpectedly',
      code: 'upstream_error',
    })
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledWith({
      messageId: 'assistant-1',
      chatId: 'chat-1',
      content: 'Partial',
      model: 'test-model',
      truncated: true,
      error: 'The model stopped unexpectedly',
    })
  })

  it('keeps the provider error code and message for real provider failures', async () => {
    mocks.streamCompletion.mockImplementation(async function* () {
      throw new ProviderError('Model is overloaded', 'upstream_unavailable')
    })

    const response = await POST(chatRequest())
    const frames = new FrameReader(response)
    await frames.drain()

    expect(frames.frames.map((frame) => frame.type)).toEqual(['meta', 'error'])
    expect(frames.frames.at(-1)).toEqual({
      type: 'error',
      message: 'Model is overloaded',
      code: 'upstream_unavailable',
    })
    expect(mocks.finalizeAssistantMessage).toHaveBeenCalledWith({
      messageId: 'assistant-1',
      chatId: 'chat-1',
      content: '',
      model: 'test-model',
      truncated: true,
      error: 'Model is overloaded',
    })
  })
})
