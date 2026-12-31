export * as CopilotWebSocket from "./websocket.js"

import { InvalidResponseDataError } from "@ai-sdk/provider"
import { AIError } from "@opencode/ai/effect"
import { Cause, Effect, Exit, Queue, Schema, Stream } from "effect"
import { Headers } from "effect/http"
import { Socket } from "effect/socket"
import { WebSocketConstructor } from "../effect/websocket-constructor.js"

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))
const terminal = new Set(["response.completed", "response.incomplete", "response.failed", "error"])
const unsupported = (message: string) =>
  new AIError({ reason: new AIError.Unsupported({ message, operation: "copilot-websocket" }) })

const transportError = (
  message: string,
  input: {
    readonly operation: "request" | "read"
    readonly url?: string
    readonly code?: string
    readonly phase?: AIError.Network["phase"]
    readonly delivery?: AIError.Network["delivery"]
    readonly cause?: unknown
  },
) =>
  new AIError({
    reason: new AIError.Network({
      message,
      cause: input.cause,
      transport: "websocket",
      operation: input.operation,
      url: input.url,
      code: input.code,
      phase: input.phase,
      delivery: input.delivery,
    }),
  })

const binaryMessage = (data: unknown): Uint8Array | undefined => {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

const openConnection = (url: string, headers: Headers.Headers) =>
  Effect.gen(function* () {
    const constructor = yield* Socket.WebSocketConstructor
    const ws = yield* Effect.try({
      try: () => constructor(url, { headers }),
      catch: (cause) =>
        transportError(cause instanceof Error ? cause.message : "Failed to construct WebSocket", {
          cause,
          url,
          operation: "request",
          phase: "connect",
          delivery: "not-sent",
        }),
    })
    yield* Effect.callback<void, AIError>((resume, signal) => {
      if (ws.readyState === globalThis.WebSocket.OPEN) {
        resume(Effect.void)
        return
      }
      if (ws.readyState === globalThis.WebSocket.CLOSING || ws.readyState === globalThis.WebSocket.CLOSED) {
        resume(
          Effect.fail(
            transportError(`WebSocket closed before opening (state ${ws.readyState})`, {
              url,
              operation: "request",
              code: "closed",
              phase: "connect",
              delivery: "not-sent",
            }),
          ),
        )
        return
      }
      const cleanup = () => {
        ws.removeEventListener("open", onOpen)
        ws.removeEventListener("error", onError)
        ws.removeEventListener("close", onClose)
        signal.removeEventListener("abort", onAbort)
      }
      const onAbort = () => {
        cleanup()
        ws.addEventListener("error", () => {}, { once: true })
        ws.close(1000)
      }
      const onOpen = () => {
        cleanup()
        resume(Effect.void)
      }
      const onError = (event: unknown) => {
        cleanup()
        const cause = event && typeof event === "object" && "error" in event ? event.error : event
        const message = cause instanceof Error ? cause.message : "WebSocket connection failed"
        resume(
          Effect.fail(
            transportError(message, {
              cause,
              url,
              operation: "request",
              phase: "connect",
              delivery: "not-sent",
            }),
          ),
        )
      }
      const onClose = (event: unknown) => {
        cleanup()
        const code =
          event && typeof event === "object" && "code" in event && typeof event.code === "number"
            ? String(event.code)
            : "closed"
        const reason =
          event && typeof event === "object" && "reason" in event && typeof event.reason === "string"
            ? event.reason
            : ""
        resume(
          Effect.fail(
            transportError(reason ? `WebSocket closed before opening (${code}): ${reason}` : `WebSocket closed before opening (${code})`, {
              url,
              operation: "request",
              code,
              phase: "connect",
              delivery: "not-sent",
            }),
          ),
        )
      }
      ws.addEventListener("open", onOpen)
      ws.addEventListener("error", onError)
      ws.addEventListener("close", onClose)
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    })

    const queue = yield* Queue.unbounded<string | Uint8Array, AIError | Cause.Done<void>>()
    let closed = false
    const onMessage = (event: unknown) => {
      const data = event && typeof event === "object" && "data" in event ? event.data : undefined
      if (typeof data === "string") {
        Queue.offerUnsafe(queue, data)
        return
      }
      const bytes = binaryMessage(data)
      if (bytes) Queue.offerUnsafe(queue, bytes)
    }
    const onError = (event: unknown) => {
      if (closed) return
      const cause = event && typeof event === "object" && "error" in event ? event.error : event
      const message = cause instanceof Error ? cause.message : "WebSocket error"
      Queue.failCauseUnsafe(
        queue,
        Cause.fail(transportError(message, { cause, url, operation: "read", phase: "receive" })),
      )
    }
    const onClose = (event: unknown) => {
      if (closed) {
        Queue.endUnsafe(queue)
        return
      }
      const code =
        event && typeof event === "object" && "code" in event && typeof event.code === "number"
          ? String(event.code)
          : "close"
      Queue.failCauseUnsafe(
        queue,
        Cause.fail(transportError(`WebSocket closed (${code})`, { url, operation: "read", code, phase: "close" })),
      )
    }
    ws.addEventListener("message", onMessage)
    ws.addEventListener("error", onError)
    ws.addEventListener("close", onClose)

    const close = Effect.sync(() => {
      if (closed) return
      closed = true
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("error", onError)
      ws.removeEventListener("close", onClose)
      ws.addEventListener("error", () => {}, { once: true })
      try {
        if (ws.readyState === globalThis.WebSocket.OPEN || ws.readyState === globalThis.WebSocket.CONNECTING) {
          ws.close(1000)
        }
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      Queue.endUnsafe(queue)
    })

    const sendText = (text: string) =>
      Effect.try({
        try: () => ws.send(text),
        catch: (cause) =>
          transportError(cause instanceof Error ? cause.message : "WebSocket send failed", {
            cause,
            url,
            operation: "request",
            phase: "send",
            delivery: "ambiguous",
          }),
      })

    return {
      sendText,
      close,
      messages: Stream.fromQueue(queue),
    }
  })

// Preserve the existing Copilot adapter and HTTP hooks by presenting WebSocket events as SSE.
export async function request(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
  if (!/\/responses\/?$/.test(new URL(request.url).pathname))
    throw unsupported(
      'Copilot WebSockets require a Responses model. Select a Responses model or explicitly set providers.github-copilot.settings.transport to "http" for HTTPS-only models.',
    )
  const body = decodeBody(await request.clone().text())
  if (body.stream !== true)
    throw unsupported(
      'Copilot WebSockets require a streaming request. Set transport to "http" to use non-streaming HTTPS.',
    )
  // HTTP hooks may have framed the POST body; the upgrade has no HTTP body.
  request.headers.delete("content-length")
  request.headers.delete("transfer-encoding")
  const url = new URL(request.url)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const controller = new AbortController()
  const signal = AbortSignal.any([request.signal, controller.signal])
  const opened = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const connection = yield* openConnection(url.href, Headers.fromInput(request.headers))
      const { stream, ...fields } = body
      yield* connection
        .sendText(
          JSON.stringify({
            type: "response.create",
            ...fields,
            initiator: request.headers.get("x-initiator") ?? "user",
          }),
        )
        .pipe(Effect.onError(() => connection.close))
      return connection
    }).pipe(Effect.provide(WebSocketConstructor.layer)),
    { signal },
  )
  if (Exit.isFailure(opened)) throw Cause.squash(opened.cause)
  const connection = opened.value
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(output) {
        const abort = () => output.error(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
        const events = connection.messages.pipe(
          Stream.mapEffect((message) =>
            Effect.try({
              try: () => {
                const text = typeof message === "string" ? message : decoder.decode(message)
                return { text, type: decodeEvent(text).type }
              },
              catch: (cause) =>
                new InvalidResponseDataError({
                  message: "Invalid Copilot WebSocket response event",
                  data: { event: message, cause },
                }),
            }),
          ),
          Stream.takeUntil((event) => terminal.has(event.type)),
          Stream.runForEach((event) => Effect.sync(() => output.enqueue(encoder.encode(`data: ${event.text}\n\n`)))),
          Effect.ensuring(connection.close),
        )
        void Effect.runPromiseExit(events, { signal }).then((exit) => {
          signal.removeEventListener("abort", abort)
          if (signal.aborted) {
            output.error(signal.reason)
            return
          }
          if (Exit.isFailure(exit)) {
            output.error(Cause.squash(exit.cause))
            return
          }
          output.close()
        })
      },
      cancel(reason) {
        controller.abort(reason)
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}
