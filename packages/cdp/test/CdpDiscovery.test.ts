import { assert, describe, it } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { CdpDiscovery } from "@ibsen/cdp"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import type { HttpClientRequest } from "effect/http"
import { expectReason } from "./fixtures.ts"

const makeMockHttpClient = (
  handler: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    HttpClientError.HttpClientError
  >
): HttpClient.HttpClient => HttpClient.make(handler)

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: unknown,
  status = 200
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" }
    })
  )

const textResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: string,
  status = 200
) => HttpClientResponse.fromWeb(request, new Response(body, { status }))

describe("CdpDiscovery", () => {
  it.effect("fetches /json/version, /json/list, /json/new, /json/activate, /json/close, and /json/protocol", () =>
    Effect.gen(function*() {
      const seen = yield* Ref.make<ReadonlyArray<{ readonly method: string; readonly url: string }>>([])
      const httpClient = makeMockHttpClient((request) =>
        Ref.update(seen, (all) => [...all, { method: request.method, url: request.url }]).pipe(
          Effect.andThen(() => {
            if (request.url === "http://127.0.0.1:9222/json/version") {
              return Effect.succeed(
                jsonResponse(request, {
                  Browser: "Chrome/130.0.0.0",
                  "Protocol-Version": "1.3",
                  "V8-Version": "13.0.0",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc"
                })
              )
            }
            if (request.url === "http://127.0.0.1:9222/json/list") {
              return Effect.succeed(
                jsonResponse(request, [{
                  id: "T1",
                  type: "page",
                  title: "Example",
                  url: "https://example.com",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/T1"
                }])
              )
            }
            if (request.url === "http://127.0.0.1:9222/json/new?https://effect.website") {
              return Effect.succeed(
                jsonResponse(request, {
                  id: "T2",
                  type: "page",
                  title: "",
                  url: "https://effect.website"
                })
              )
            }
            if (request.url === "http://127.0.0.1:9222/json/activate/T2") {
              return Effect.succeed(textResponse(request, "Target activated"))
            }
            if (request.url === "http://127.0.0.1:9222/json/close/T2") {
              return Effect.succeed(textResponse(request, "Target is closing"))
            }
            if (request.url === "http://127.0.0.1:9222/json/protocol") {
              return Effect.succeed(jsonResponse(request, { version: { major: "1", minor: "3" }, domains: [] }))
            }
            return Effect.succeed(textResponse(request, "Not found", 404))
          })
        )
      )

      const provide = Effect.provideService(HttpClient.HttpClient, httpClient)

      const version = yield* CdpDiscovery.getVersion("http://127.0.0.1:9222/").pipe(provide)
      assert.strictEqual(version.Browser, "Chrome/130.0.0.0")
      assert.strictEqual(version["Protocol-Version"], "1.3")
      assert.strictEqual(version.webSocketDebuggerUrl, "ws://127.0.0.1:9222/devtools/browser/abc")

      const targets = yield* CdpDiscovery.listTargets("http://127.0.0.1:9222").pipe(provide)
      assert.strictEqual(targets.length, 1)
      assert.strictEqual(targets[0].id, "T1")

      const created = yield* CdpDiscovery.newTarget("http://127.0.0.1:9222", "https://effect.website").pipe(provide)
      assert.strictEqual(created.id, "T2")

      yield* CdpDiscovery.activateTarget("http://127.0.0.1:9222", "T2").pipe(provide)
      yield* CdpDiscovery.closeTarget("http://127.0.0.1:9222", "T2").pipe(provide)

      const protocol = yield* CdpDiscovery.getProtocol("http://127.0.0.1:9222").pipe(provide)
      assert.deepStrictEqual(protocol, { version: { major: "1", minor: "3" }, domains: [] })

      assert.strictEqual((yield* Ref.get(seen))[2].method, "PUT")
    }))

  it.effect("maps non-2xx HTTP status to CdpError(HttpError)", () =>
    Effect.gen(function*() {
      const httpClient = makeMockHttpClient((request) =>
        Effect.succeed(textResponse(request, "No such target id", 404))
      )
      const reason = yield* expectReason("HttpError")(
        CdpDiscovery.closeTarget("http://127.0.0.1:9222", "missing").pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient)
        )
      )
      assert.strictEqual(reason.status, 404)
      assert.strictEqual(reason.description, "No such target id")
    }))

  it.effect("maps malformed payloads to CdpError(ValidationError) and network failures to TransportError", () =>
    Effect.gen(function*() {
      const badJsonClient = makeMockHttpClient((request) => Effect.succeed(jsonResponse(request, { unexpected: true })))
      yield* expectReason("ValidationError")(
        CdpDiscovery.getVersion("http://127.0.0.1:9222").pipe(
          Effect.provideService(HttpClient.HttpClient, badJsonClient)
        )
      )

      const failingClient = makeMockHttpClient((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "ECONNREFUSED"
            })
          })
        )
      )
      yield* expectReason("TransportError")(
        CdpDiscovery.listTargets("http://127.0.0.1:9222").pipe(
          Effect.provideService(HttpClient.HttpClient, failingClient)
        )
      )
    }))
})
