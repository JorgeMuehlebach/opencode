import { describe, expect } from "bun:test"
import { ai, Message } from "@opencode/ai/effect"
import { LLMClient, RequestExecutor, type HttpMiddleware } from "@opencode/ai/route"
import { AISDK } from "@opencode/core/aisdk"
import { Credential } from "@opencode/core/credential"
import { CopilotModels } from "@opencode/core/github-copilot/models"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { GithubCopilotPlugin } from "@opencode/core/plugin/provider/github-copilot"
import { Effect, Layer, Schema, Struct } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { testEffect } from "../lib/effect"
import { makeWebSocketServer } from "../lib/websocket-server"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)
const decodeBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))
const client = LLMClient.layer.pipe(
  Layer.provide(
    Layer.succeed(
      RequestExecutor.Service,
      RequestExecutor.Service.of({ execute: () => Effect.die("Unexpected native HTTP request") }),
    ),
  ),
)

const response = (index: number) => [
  { type: "response.created", response: { id: `resp_${index}`, created_at: 1, model: "fixture" } },
  { type: "response.output_text.delta", item_id: `msg_${index}`, delta: `Reply ${index}` },
  {
    type: "response.completed",
    response: { id: `resp_${index}`, status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
  },
]

describe("Copilot catalog to SDK WebSocket bridge", () => {
  for (const mode of [
    "websocket",
    "rejected",
    "http-failed",
    "closed",
    "partial",
    "provider-error",
    "malformed",
    "http",
    "https-only",
  ] as const) {
    it.live(`uses ${mode} policy and keeps Responses requests on their API`, () =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = []
        const httpHeaders: Array<Record<string, string>> = []
        const paths: string[] = []
        const hooks: string[] = []
        const server = yield* makeWebSocketServer({
          upgrade: () => mode !== "rejected" && mode !== "http-failed",
          http: async (request) => {
            if (new URL(request.url).pathname === "/models")
              return Response.json({
                data: [
                  {
                    id: "gpt-6.1-sol",
                    name: "Sol",
                    version: "2026-10-01",
                    model_picker_enabled: true,
                    supported_endpoints: mode === "https-only" ? ["/responses"] : ["/responses", "ws:/responses"],
                    capabilities: {
                      family: "gpt",
                      limits: { max_prompt_tokens: 200000, max_output_tokens: 32000 },
                      supports: { tool_calls: true },
                    },
                  },
                ],
              })
            httpHeaders.push(Object.fromEntries(request.headers))
            paths.push(new URL(request.url).pathname)
            bodies.push(decodeBody(await request.json()))
            if (mode === "http-failed" && bodies.length === 1)
              return Response.json(
                { error: { message: "Fixture rate limit", type: "rate_limit_error" } },
                { status: 429 },
              )
            return new Response(
              response(bodies.length)
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              {
                headers: { "content-type": "text/event-stream" },
              },
            )
          },
          message: (socket, message) => {
            bodies.push(decodeBody(JSON.parse(message.toString())))
            if (mode === "closed") return socket.close()
            if (mode === "partial") {
              response(bodies.length)
                .slice(0, 2)
                .forEach((event) => socket.send(JSON.stringify(event)))
              return socket.close()
            }
            if (mode === "provider-error")
              return socket.send(
                JSON.stringify({
                  type: "error",
                  error: {
                    type: "invalid_request_error",
                    code: "model_not_supported",
                    message: "Fixture model unavailable",
                  },
                }),
              )
            if (mode === "malformed") return socket.send('{"type":')
            response(bodies.length).forEach((event) => socket.send(JSON.stringify(event)))
          },
        })
        const baseURL = server.url.replace(/^ws/, "http").replace(/\/responses$/, "")
        const httpClient = yield* HttpClient.HttpClient
        const models = yield* CopilotModels.get(httpClient, baseURL, {}, [])
        const info = models.get(Model.ID.make("gpt-6.1-sol"))
        if (!info) throw new Error("Expected advertised Copilot model")
        const plugin = yield* Plugin.Service
        const host = yield* PluginHost.make(plugin, "test")
        yield* GithubCopilotPlugin.effect(host)
        const aisdk = yield* AISDK.Service
        const model = yield* ModelResolver.fromCatalogModel(
          // No cached WebSocket capability flag: the policy still applies if discovery was unavailable.
          {
            ...info,
            headers: { ...info.headers, "Copilot-Session-Token": "fixture-auto-token" },
            settings: {
              ...(mode === "https-only" ? info.settings : Struct.omit(info.settings ?? {}, ["websocket"])),
              ...(mode === "http" ? { transport: "http" } : {}),
            },
          },
          Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("device"),
            access: "fixture-copilot-token",
            refresh: "fixture-copilot-token",
            expires: 0,
          }),
          { loadAISDK: (model) => aisdk.model(model) },
        )
        const llm = yield* LLMClient.Service
        if (mode === "closed" || mode === "partial" || mode === "provider-error" || mode === "malformed") {
          const error = yield* llm.generate(ai.request({ model, prompt: "First" })).pipe(Effect.flip)
          expect(error).toBeDefined()
          expect(httpHeaders).toHaveLength(0)
          expect(bodies).toHaveLength(1)
          expect(server.state.opens).toBe(1)
          return
        }
        const middleware: HttpMiddleware = (request, handler) => {
          hooks.push(request.url)
          return Effect.gen(function* () {
            const web = yield* HttpClientRequest.toWeb(request)
            const body = decodeBody(yield* Effect.promise(() => web.json()))
            return yield* handler(
              HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.setHeader(request, "x-hook", "applied"), {
                ...body,
                metadata: { hook: "applied" },
              }),
            )
          })
        }
        if (mode === "http-failed") {
          const first = yield* llm.generate(ai.request({ model, prompt: "First" })).pipe(Effect.flip)
          expect(first.status).toBe(429)
          const second = yield* llm.generate(ai.request({ model, prompt: "Retry" }))
          expect(second.text).toBe("Reply 2")
          expect(paths).toEqual(["/responses", "/responses"])
          expect(server.state.headers.filter((headers) => headers.upgrade === "websocket")).toHaveLength(1)
          return
        }
        const first = yield* llm.generate(ai.request({ model, prompt: "First" }), { http: middleware })
        const second = yield* llm.generate(
          ai.request({ model, messages: [Message.user("First"), first.message, Message.user("Second")] }),
          { http: middleware },
        )
        expect(first.text).toBe("Reply 1")
        expect(second.text).toBe("Reply 2")
        expect(model.route.providerMetadataKey).toBe("copilot")
        const handshakes = server.state.headers.filter((headers) => headers.upgrade === "websocket")
        if (mode === "websocket") {
          expect(handshakes).toHaveLength(2)
          expect(handshakes.every((headers) => headers.authorization === "Bearer fixture-copilot-token")).toBe(true)
          expect(handshakes[0]?.["x-github-api-version"]).toBe("2026-08-01")
          expect(handshakes[0]?.["copilot-session-token"]).toBe("fixture-auto-token")
          expect(server.state.opens).toBe(2)
          expect(httpHeaders).toHaveLength(0)
          expect(bodies[1]).toMatchObject({ type: "response.create", initiator: "user", store: false })
          expect(bodies[1]?.stream).toBeUndefined()
        }
        if (mode !== "websocket") {
          expect(handshakes).toHaveLength(mode === "rejected" ? 1 : 0)
          expect(paths).toEqual(["/responses", "/responses"])
          expect(httpHeaders).toHaveLength(2)
          expect(httpHeaders.every((headers) => headers.authorization === "Bearer fixture-copilot-token")).toBe(true)
          expect(httpHeaders.every((headers) => headers["copilot-session-token"] === "fixture-auto-token")).toBe(true)
          expect(httpHeaders.every((headers) => headers["x-hook"] === "applied")).toBe(true)
          expect(bodies[1]?.stream).toBe(true)
        }
        expect(hooks).toHaveLength(2)
        expect(bodies.every((body) => JSON.stringify(body.metadata) === '{"hook":"applied"}')).toBe(true)
        expect(bodies[1]?.previous_response_id).toBeUndefined()
        expect(bodies[1]?.input).toHaveLength(3)
      }).pipe(Effect.provide(client)),
    )
  }
})
