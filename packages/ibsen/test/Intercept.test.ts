import { BrowserContext, Intercept, Page } from "ibsen"
import * as InternalIntercept from "ibsen/internal/intercept"
import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, pipe, Redacted, Scope, Stream } from "effect"
import * as Cookies from "effect/http/Cookies"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as TestClock from "effect/testing/TestClock"
import { expectBrowserReason, makeMockBrowser } from "./fixtures.ts"

class ApiToken extends Context.Service<ApiToken, string>()("test/ApiToken") {}
class AuditTag extends Context.Service<AuditTag, string>()("test/AuditTag") {}

const decodeBase64Utf8 = (b64: unknown): string =>
  new TextDecoder().decode(Uint8Array.from(atob(String(b64)), (c) => c.charCodeAt(0)))

describe("Intercept", () => {
  it.effect("builds pipeable actions and modifiers (json, jsonUnsafe, html, text, empty, uint8Array, body, fromHttpResponse)", () =>
    Effect.gen(function*() {
      // json (Effect) succeeds on serializable values and fails with HttpBodyError on circular data
      const okJson = yield* Intercept.json({ ok: true }, { status: 201 })
      assert.isTrue(Intercept.isAction(okJson))
      assert.strictEqual(okJson._tag, "Fulfill")
      assert.strictEqual(okJson.status, 201)
      assert.isTrue(HttpBody.isHttpBody(okJson.body))

      const circular: Record<string, unknown> = {}
      circular.self = circular
      const jsonErr = yield* Effect.flip(Intercept.json(circular))
      assert.isTrue(HttpBody.isHttpBodyError(jsonErr))
      assert.strictEqual(jsonErr.reason._tag, "JsonError")

      // Sync builders + pipeable modifiers
      const pipedFulfill = Intercept.jsonUnsafe({ count: 1 }).pipe(
        Intercept.setStatus(202, "Accepted"),
        Intercept.setHeader("X-Token", Redacted.make("top-secret")),
        Intercept.setHeaders({ "X-Custom": "a", "x-temp": "remove-me" }),
        Intercept.removeHeader("X-TEMP")
      )
      assert.strictEqual(pipedFulfill._tag, "Fulfill")
      assert.strictEqual(pipedFulfill.status, 202)
      assert.strictEqual(pipedFulfill.statusText, "Accepted")
      const fulfillHeaders = Headers.fromInput(pipedFulfill.headers as Headers.Input)
      assert.strictEqual(fulfillHeaders["x-token"], "top-secret")
      assert.strictEqual(fulfillHeaders["x-custom"], "a")
      assert.isUndefined(fulfillHeaders["x-temp"])

      const htmlAction = Intercept.html("<h1>Hello</h1>")
      assert.strictEqual(htmlAction.status, 200)
      assert.isTrue(
        HttpBody.isHttpBody(htmlAction.body) &&
          htmlAction.body._tag === "Uint8Array" &&
          htmlAction.body.contentType === "text/html; charset=utf-8"
      )

      const textAction = Intercept.text("plain", { contentType: "text/csv" })
      assert.strictEqual(textAction.status, 200)
      assert.isTrue(
        HttpBody.isHttpBody(textAction.body) &&
          textAction.body._tag === "Uint8Array" &&
          textAction.body.contentType === "text/csv"
      )

      const emptyAction = Intercept.empty()
      assert.strictEqual(emptyAction.status, 204)

      const binAction = Intercept.uint8Array(new Uint8Array([1, 2, 3]), { contentType: "image/png" })
      assert.strictEqual(binAction.status, 200)
      assert.isTrue(
        HttpBody.isHttpBody(binAction.body) &&
          binAction.body._tag === "Uint8Array" &&
          binAction.body.contentType === "image/png"
      )

      const bodyAction = Intercept.body(HttpBody.text("raw-body"), { status: 206 })
      assert.strictEqual(bodyAction.status, 206)

      // fromHttpResponse preserves status, statusText, headers, cookies, and body
      const serverResp = HttpServerResponse.text("from-server", {
        status: 201,
        statusText: "Created",
        headers: { "x-from": "http-server" },
        cookies: Cookies.fromIterable([Cookies.makeCookieUnsafe("sid", "abc")])
      })
      const converted = Intercept.fromHttpResponse(serverResp)
      assert.strictEqual(converted._tag, "Fulfill")
      assert.strictEqual(converted.status, 201)
      assert.strictEqual(converted.statusText, "Created")
      const convertedHeaders = Headers.fromInput(converted.headers as Headers.Input)
      assert.strictEqual(convertedHeaders["x-from"], "http-server")
      assert.include(convertedHeaders["set-cookie"] ?? "", "sid=abc")

      // Request override modifiers & removeHeader preserving undefined when headers unset
      const unsetProceed = Intercept.proceed().pipe(Intercept.removeHeader("x-missing"))
      assert.strictEqual(unsetProceed._tag, "Proceed")
      assert.isUndefined(unsetProceed.headers)

      const unsetFallback = Intercept.fallback().pipe(Intercept.removeHeader("x-missing"))
      assert.strictEqual(unsetFallback._tag, "Fallback")
      assert.isUndefined(unsetFallback.headers)

      const modifiedProceed = Intercept.proceed().pipe(
        Intercept.withUrl("https://override.test/v2"),
        Intercept.withMethod("POST"),
        Intercept.withPostData("payload=1"),
        Intercept.setHeader("Authorization", Redacted.make("Bearer 123"))
      )
      assert.strictEqual(modifiedProceed.url, "https://override.test/v2")
      assert.strictEqual(modifiedProceed.method, "POST")
      assert.strictEqual(modifiedProceed.postData, "payload=1")
      assert.strictEqual(
        Headers.fromInput(modifiedProceed.headers as Headers.Input)["authorization"],
        "Bearer 123"
      )
    }))

  it.effect("pushes static RequestPatterns across Intercept.all into Fetch.enable and disables on scope exit", () =>
    Effect.gen(function*() {
      const failed = yield* Deferred.make<Record<string, unknown>>()
      const fulfilled = yield* Deferred.make<Record<string, unknown>>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.failRequest") {
          Deferred.doneUnsafe(failed, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(fulfilled, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        return undefined
      })

      const routes = Intercept.all([
        Intercept.block({ resourceType: ["image", "font"] }),
        Intercept.mockJson("https://api.example.com/users", [{ id: 1 }]),
        Intercept.modifyResponse("https://api.example.com/items", () => Intercept.proceed())
      ])
      assert.isTrue(Intercept.isRoute(routes))

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* Effect.gen(function*() {
          const cmdsBefore = yield* mock.sentCommands
          const enableCmd = cmdsBefore.find((c) => c.method === "Fetch.enable")
          assert.deepStrictEqual(enableCmd?.params?.patterns, [
            { resourceType: "Image", requestStage: "Request" },
            { resourceType: "Font", requestStage: "Request" },
            { urlPattern: "https://api.example.com/users" },
            { urlPattern: "https://api.example.com/items", requestStage: "Response" }
          ])

          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-img",
              request: { url: "https://example.com/hero.png", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Image"
            },
            sessionId
          )
          const failParams = yield* Deferred.await(failed)
          assert.deepStrictEqual(failParams, {
            requestId: "req-img",
            errorReason: "BlockedByClient"
          })

          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-users",
              request: { url: "https://api.example.com/users", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            sessionId
          )
          const fulfillParams = yield* Deferred.await(fulfilled)
          assert.strictEqual(fulfillParams.requestId, "req-users")
          assert.strictEqual(fulfillParams.responseCode, 200)
          assert.strictEqual(decodeBase64Utf8(fulfillParams.body), "[{\"id\":1}]")
        }).pipe(Intercept.withRoutes(routes))

        // Exiting withRoutes disables Fetch
        const cmdsAfter = yield* mock.sentCommands
        assert.isDefined(cmdsAfter.find((c) => c.method === "Fetch.disable"))
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("composes delay -> mockJson inside Intercept.all, mockHtml, and middleware preserving static pushdown", () =>
    Effect.gen(function*() {
      const fulfilledList: Array<Record<string, unknown>> = []
      const jsonDone = yield* Deferred.make<void>()
      const htmlDone = yield* Deferred.make<void>()
      const seenUrls: Array<string> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.fulfillRequest") {
          const params = cmd.params ?? {}
          fulfilledList.push(params)
          if (params.requestId === "req-delayed") Deferred.doneUnsafe(jsonDone, Effect.void)
          if (params.requestId === "req-html") Deferred.doneUnsafe(htmlDone, Effect.void)
          return { result: {} }
        }
        return undefined
      })

      const routes = Intercept.all([
        Intercept.delay("https://api.example.com/delayed", "200 millis"),
        Intercept.mockJson(
          "https://api.example.com/delayed",
          (req) => Effect.map(ApiToken, (token) => ({ url: req.url, token }))
        ),
        Intercept.mockHtml("https://app.example.com/page", (req) => `<p>${req.method}</p>`)
      ]).pipe(
        Intercept.middleware((request, next) =>
          Effect.gen(function*() {
            const tag = yield* AuditTag
            seenUrls.push(`${tag}:${request.url}`)
            const action = yield* next
            return action._tag === "Fulfill"
              ? Intercept.setHeader(action, "x-audited", tag)
              : action
          })
        )
      )

      const pageLayer = Intercept.layer(routes).pipe(
        Layer.provideMerge(Page.layerIsolated())
      )

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Middleware preserved static urlPattern pushdown across Intercept.all
        const cmds = yield* mock.sentCommands
        const enableCmd = cmds.find((c) => c.method === "Fetch.enable")
        assert.deepStrictEqual(enableCmd?.params?.patterns, [
          { urlPattern: "https://api.example.com/delayed" },
          { urlPattern: "https://api.example.com/delayed" },
          { urlPattern: "https://app.example.com/page" }
        ])

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-delayed",
            request: { url: "https://api.example.com/delayed", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )

        // Not fulfilled before delay elapses
        yield* TestClock.adjust("100 millis")
        assert.isFalse(yield* Deferred.isDone(jsonDone))

        yield* TestClock.adjust("100 millis")
        yield* Deferred.await(jsonDone)

        const delayedParams = fulfilledList.find((r) => r.requestId === "req-delayed")!
        assert.strictEqual(
          decodeBase64Utf8(delayedParams.body),
          JSON.stringify({ url: "https://api.example.com/delayed", token: "tok-1" })
        )
        const delayedHeaders = delayedParams.responseHeaders as Array<{ name: string; value: string }>
        assert.isDefined(delayedHeaders.find((h) => h.name === "x-audited" && h.value === "audit-v1"))
        assert.isDefined(delayedHeaders.find((h) => h.name === "content-type" && h.value === "application/json"))

        // HTML mock with middleware header
        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-html",
            request: { url: "https://app.example.com/page", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Document"
          },
          sessionId
        )
        yield* Deferred.await(htmlDone)
        const htmlParams = fulfilledList.find((r) => r.requestId === "req-html")!
        assert.strictEqual(decodeBase64Utf8(htmlParams.body), "<p>GET</p>")
        const htmlHeaders = htmlParams.responseHeaders as Array<{ name: string; value: string }>
        assert.isDefined(htmlHeaders.find((h) => h.name === "content-type" && h.value === "text/html; charset=utf-8"))
        assert.isDefined(htmlHeaders.find((h) => h.name === "x-audited" && h.value === "audit-v1"))

        assert.deepStrictEqual(seenUrls, [
          "audit-v1:https://api.example.com/delayed",
          "audit-v1:https://api.example.com/delayed",
          "audit-v1:https://app.example.com/page"
        ])
      }).pipe(
        Effect.provide(pageLayer),
        Effect.provideService(ApiToken, "tok-1"),
        Effect.provideService(AuditTag, "audit-v1"),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("enforces modifyRequestHeaders object merge + callback header removal and case-insensitive fallback chaining", () =>
    Effect.gen(function*() {
      const continued: Array<Record<string, unknown>> = []
      const req1Done = yield* Deferred.make<void>()
      const req2Done = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.continueRequest") {
          const params = cmd.params ?? {}
          continued.push(params)
          if (params.requestId === "req-mod") Deferred.doneUnsafe(req1Done, Effect.void)
          if (params.requestId === "req-fallback") Deferred.doneUnsafe(req2Done, Effect.void)
          return { result: {} }
        }
        return undefined
      })

      const routes = Intercept.all([
        // 1) Object merge preserves existing headers & merges Redacted values
        Intercept.modifyRequestHeaders("**/api/mod", {
          "X-Auth": Redacted.make("secret-key"),
          "X-Temp": "drop-me",
          "X-Shared": "v1"
        }),
        // 2) Callback replaces headers, removing both earlier-added X-Temp and original X-Orig
        Intercept.modifyRequestHeaders("**/api/mod", (headers) =>
          pipe(
            headers,
            Headers.remove("x-temp"),
            Headers.remove("x-orig"),
            Headers.set("x-shared", "v2")
          )),
        // 3) Effectful callback adds another header without resurrecting removed headers
        Intercept.modifyRequestHeaders(
          "**/api/mod",
          (headers) => Effect.map(ApiToken, (token) => Headers.set(headers, "x-env-token", token))
        ),
        // Case-insensitive incremental fallback chaining
        Intercept.route(
          "**/api/fallback",
          () => Intercept.fallback({ headers: { "X-First": "1", "X-Merge": "first" } })
        ),
        Intercept.route(
          "**/api/fallback",
          () => Intercept.proceed({ headers: { "x-merge": "second", "x-second": "2" } })
        )
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-mod",
            request: {
              url: "https://example.com/api/mod",
              method: "GET",
              headers: { Accept: "application/json", "X-Orig": "remove-me" }
            },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )
        yield* Deferred.await(req1Done)

        const modParams = continued.find((c) => c.requestId === "req-mod")!
        const modHeaders = Object.fromEntries(
          (modParams.headers as Array<{ name: string; value: string }>).map((h) => [h.name, h.value])
        )
        assert.deepStrictEqual(modHeaders, {
          accept: "application/json",
          "x-auth": "secret-key",
          "x-shared": "v2",
          "x-env-token": "env-99"
        })

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-fallback",
            request: { url: "https://example.com/api/fallback", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )
        yield* Deferred.await(req2Done)

        const fbParams = continued.find((c) => c.requestId === "req-fallback")!
        const fbHeaders = Object.fromEntries(
          (fbParams.headers as Array<{ name: string; value: string }>).map((h) => [h.name, h.value])
        )
        assert.deepStrictEqual(fbHeaders, {
          "x-first": "1",
          "x-merge": "second",
          "x-second": "2"
        })
      }).pipe(
        Intercept.withRoutes(routes),
        Page.withIsolated(),
        Effect.provideService(ApiToken, "env-99"),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("enforces explicit precedence: first-match-wins in all, inner beats outer, page beats context", () =>
    Effect.gen(function*() {
      const fulfilledByReq = new Map<string, Record<string, unknown>>()
      const doneAll = yield* Deferred.make<void>()
      const doneInner = yield* Deferred.make<void>()
      const donePage = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.fulfillRequest") {
          const params = cmd.params ?? {}
          const id = String(params.requestId)
          fulfilledByReq.set(id, params)
          if (id === "req-all") Deferred.doneUnsafe(doneAll, Effect.void)
          if (id === "req-inner") Deferred.doneUnsafe(doneInner, Effect.void)
          if (id === "req-page-vs-ctx") Deferred.doneUnsafe(donePage, Effect.void)
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        // Context-level route registered on context
        yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          const sessionId = mock.sessionForTarget(pageId)

          // Outer page registration: Intercept.all has first-match-wins (first rule beats second rule)
          yield* Effect.gen(function*() {
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId: "req-all",
                request: { url: "https://example.com/api/first", method: "GET", headers: {} },
                frameId: "frame-1",
                resourceType: "Fetch"
              },
              sessionId
            )
            yield* Deferred.await(doneAll)
            assert.strictEqual(decodeBase64Utf8(fulfilledByReq.get("req-all")?.body), "\"first-in-all\"")

            // Inner page registration beats outer page registration
            yield* Effect.gen(function*() {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId: "req-inner",
                  request: { url: "https://example.com/api/first", method: "GET", headers: {} },
                  frameId: "frame-1",
                  resourceType: "Fetch"
                },
                sessionId
              )
              yield* Deferred.await(doneInner)
              assert.strictEqual(decodeBase64Utf8(fulfilledByReq.get("req-inner")?.body), "\"inner-wins\"")
            }).pipe(
              Intercept.withRoutes(Intercept.mockJson("**/api/first", "inner-wins"))
            )

            // Context route registered AFTER page route still yields to page route (page beats context)
            yield* Effect.gen(function*() {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId: "req-page-vs-ctx",
                  request: { url: "https://example.com/api/first", method: "GET", headers: {} },
                  frameId: "frame-1",
                  resourceType: "Fetch"
                },
                sessionId
              )
              yield* Deferred.await(donePage)
              assert.strictEqual(decodeBase64Utf8(fulfilledByReq.get("req-page-vs-ctx")?.body), "\"first-in-all\"")
            }).pipe(
              Intercept.withContextRoutes(Intercept.mockJson("**/api/first", "context-loses"))
            )
          }).pipe(
            Intercept.withRoutes(
              Intercept.all([
                Intercept.mockJson("**/api/first", "first-in-all"),
                Intercept.mockJson("**/api/*", "second-in-all")
              ])
            )
          )
        }).pipe(Page.withNew)
      }).pipe(
        Intercept.withContextRoutes(Intercept.mockJson("**/api/*", "outer-context")),
        BrowserContext.withNew(),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("context-level Intercept.layerContext applies to newly created pages and translates ErrorReason and ResourceType", () =>
    Effect.gen(function*() {
      const aborted = yield* Deferred.make<Record<string, unknown>>()
      const seenTypes: Array<Intercept.ResourceType> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.failRequest") {
          Deferred.doneUnsafe(aborted, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        return undefined
      })

      const ctxRoutes = Intercept.all([
        Intercept.route(/\.tracker\./, (req) => {
          seenTypes.push(req.resourceType)
          return Intercept.abort("access-denied")
        }),
        Intercept.route("**/unknown-type", (req) => {
          seenTypes.push(req.resourceType)
          return Intercept.proceed()
        })
      ])

      const envLayer = Page.layer.pipe(
        Layer.provide(
          Intercept.layerContext(ctxRoutes).pipe(
            Layer.provideMerge(BrowserContext.layer())
          )
        )
      )

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-track",
            request: { url: "https://a.tracker.test/pixel.js", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Script"
          },
          sessionId
        )

        assert.deepStrictEqual(yield* Deferred.await(aborted), {
          requestId: "req-track",
          errorReason: "AccessDenied"
        })

        // Unknown and prototype-key resource types safely fall back to "other"
        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-unknown",
            request: { url: "https://example.com/unknown-type", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "toString"
          },
          sessionId
        )
        while (seenTypes.length < 2) {
          yield* Effect.yieldNow
        }
        assert.deepStrictEqual(seenTypes, ["script", "other"])
      }).pipe(Effect.provide(envLayer), Effect.provide(mock.layer))
    }))

  it.effect("aborts paused request when fulfill HttpBody.Stream fails and surfaces invalid base64 responseBody", () =>
    Effect.gen(function*() {
      const failed = yield* Deferred.make<Record<string, unknown>>()
      const bodyExit = yield* Deferred.make<Exit.Exit<Uint8Array, unknown>>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.failRequest") {
          Deferred.doneUnsafe(failed, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.getResponseBody") {
          return { result: { body: "!!!not-valid-base64!!!", base64Encoded: true } }
        }
        return undefined
      })

      const routes = Intercept.all([
        Intercept.route(
          "**/failing-stream",
          () => Intercept.body(HttpBody.stream(Stream.fail(new Error("disk read failed"))))
        ),
        Intercept.modifyResponse(/\/bad-base64$/, (req) =>
          Effect.gen(function*() {
            const exit = yield* Effect.exit(req.responseBody)
            Deferred.doneUnsafe(bodyExit, Exit.succeed(exit))
            return Intercept.proceed()
          }))
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // RegExp modifyResponse pushes { requestStage: "Response" } to CDP Fetch.enable
        const enableCmd = (yield* mock.sentCommands).find((c) => c.method === "Fetch.enable")
        const patterns = (enableCmd?.params?.patterns ?? []) as Array<{ readonly requestStage?: string }>
        assert.isDefined(patterns.find((p) => p.requestStage === "Response"))

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-stream-fail",
            request: { url: "https://example.com/failing-stream", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )

        const failParams = yield* Deferred.await(failed)
        assert.deepStrictEqual(failParams, {
          requestId: "req-stream-fail",
          errorReason: "Failed"
        })

        const cmds = yield* mock.sentCommands
        assert.isUndefined(cmds.find((c) => c.method === "Fetch.fulfillRequest"))

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-bad-b64",
            request: { url: "https://example.com/bad-base64", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch",
            responseStatusCode: 200
          },
          sessionId
        )

        const badBase64Exit = yield* Deferred.await(bodyExit)
        const badBase64Reason = yield* Effect.suspend(() => badBase64Exit).pipe(
          expectBrowserReason("ProtocolError")
        )
        assert.strictEqual(badBase64Reason.method, "Fetch.getResponseBody")
      }).pipe(Intercept.withRoutes(routes), Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("uses Fetch.continueResponse for modifyResponse without firing request-stage string matchers and serializes concurrent reconcile", () =>
    Effect.gen(function*() {
      const continuedResponses: Array<Record<string, unknown>> = []
      const secondResponseDone = yield* Deferred.make<void>()
      let requestRuleHits = 0
      let concurrentHandled = 0
      const concurrentDone = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.continueResponse") {
          continuedResponses.push(cmd.params ?? {})
          if (continuedResponses.length === 2) Deferred.doneUnsafe(secondResponseDone, Effect.void)
          return { result: {} }
        }
        if (cmd.method === "Fetch.failRequest" && cmd.params?.requestId === "req-concurrent") {
          concurrentHandled++
          Deferred.doneUnsafe(concurrentDone, Effect.void)
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        const routes = Intercept.all([
          // Request-stage string matcher on same URL must NOT fire during response stage
          Intercept.route("**/resp/*", () => {
            requestRuleHits += 1
            return Intercept.abort("access-denied")
          }),
          Intercept.modifyResponse("**/resp/plain", () => Intercept.proceed()),
          Intercept.modifyResponse(
            "**/resp/headers",
            () => Intercept.proceed().pipe(Intercept.setHeader("x-modified", "yes"))
          )
        ])

        yield* Effect.gen(function*() {
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-resp-1",
              request: { url: "https://example.com/resp/plain", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch",
              responseStatusCode: 200
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-resp-2",
              request: { url: "https://example.com/resp/headers", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch",
              responseStatusCode: 202
            },
            sessionId
          )

          yield* Deferred.await(secondResponseDone)
          assert.strictEqual(requestRuleHits, 0)
          const plain = continuedResponses.find((r) => r.requestId === "req-resp-1")
          const modified = continuedResponses.find((r) => r.requestId === "req-resp-2")
          assert.deepStrictEqual(plain, { requestId: "req-resp-1" })
          assert.deepStrictEqual(modified, {
            requestId: "req-resp-2",
            responseCode: 202,
            responseHeaders: [{ name: "x-modified", value: "yes" }]
          })
        }).pipe(Intercept.withRoutes(routes))

        // Concurrent route registrations on a fresh page must only spawn one listener fiber
        yield* Effect.gen(function*() {
          const page2Id = yield* Page.id
          const session2 = mock.sessionForTarget(page2Id)
          const waitForConcurrent = Deferred.await(concurrentDone)

          const fiberA = yield* waitForConcurrent.pipe(
            Intercept.withRoutes(Intercept.block("**/concurrent-a")),
            Effect.forkChild
          )
          const fiberB = yield* waitForConcurrent.pipe(
            Intercept.withRoutes(Intercept.block("**/concurrent-b")),
            Effect.forkChild
          )
          const fiberC = yield* waitForConcurrent.pipe(
            Intercept.withRoutes(Intercept.block("**/concurrent-c")),
            Effect.forkChild
          )

          // Let all three concurrent registrations complete
          while (
            (yield* mock.sentCommands).filter((c) => c.method === "Fetch.enable" && c.sessionId === session2).length < 3
          ) {
            yield* Effect.yieldNow
          }

          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-concurrent",
              request: { url: "https://example.com/concurrent-b", method: "GET", headers: {} },
              frameId: "frame-2",
              resourceType: "Fetch"
            },
            session2
          )
          yield* Fiber.join(fiberA)
          yield* Fiber.join(fiberB)
          yield* Fiber.join(fiberC)
          yield* Effect.yieldNow
          assert.strictEqual(concurrentHandled, 1)
        }).pipe(Page.withNew)
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      assert.isUndefined(
        cmds.find(
          (c) =>
            c.method === "Fetch.continueRequest" &&
            (c.params?.requestId === "req-resp-1" || c.params?.requestId === "req-resp-2")
        )
      )
    }))

  it.effect("serializes HttpBody.FormData, preserves duplicate headers, matches wildcard braces consistently, and recovers from handler defects", () =>
    Effect.gen(function*() {
      const fulfilled = yield* Deferred.make<Record<string, unknown>>()
      const aborted = yield* Deferred.make<Record<string, unknown>>()
      const continuedDefect = yield* Deferred.make<Record<string, unknown>>()
      const seenMultiHeader = yield* Deferred.make<string>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(fulfilled, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.failRequest") {
          Deferred.doneUnsafe(aborted, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.continueRequest" && cmd.params?.requestId === "req-defect") {
          Deferred.doneUnsafe(continuedDefect, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        return undefined
      })

      const routes = Intercept.all([
        Intercept.route("**/upload", () => Intercept.body(HttpBody.formDataRecord({ greeting: "hello-form" }))),
        // Wildcard + brace expansion without ** should match nested paths and NOT push down urlPattern
        Intercept.block("https://cdn.test/*.{js,css}"),
        // Literal braces without a comma should match literally AND push down to CDP
        Intercept.block("https://example.com/items/{123}", "access-denied"),
        // Duplicate response headers should be preserved rather than overwritten
        Intercept.modifyResponse("**/multi-header", (req) => {
          const val = req.responseHeaders._tag === "Some" ? req.responseHeaders.value["x-multi"] ?? "" : ""
          Deferred.doneUnsafe(seenMultiHeader, Effect.succeed(val))
          return Intercept.proceed()
        }),
        // Defective handler must still continue paused request
        Intercept.route("**/defect", () => {
          throw new Error("handler bug")
        })
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-form",
            request: { url: "https://example.com/upload", method: "POST", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )

        const formFulfill = yield* Deferred.await(fulfilled)
        assert.include(decodeBase64Utf8(formFulfill.body), "hello-form")
        const formHeaders = formFulfill.responseHeaders as Array<{ name: string; value: string }>
        const ct = formHeaders.find((h) => h.name === "content-type")
        assert.isDefined(ct)
        assert.include(ct?.value ?? "", "multipart/form-data")

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-cdn",
            request: { url: "https://cdn.test/assets/sub/app.js", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Script"
          },
          sessionId
        )
        const abortParams = yield* Deferred.await(aborted)
        assert.strictEqual(abortParams.requestId, "req-cdn")

        const cmdsForPatterns = yield* mock.sentCommands
        const enableCmds = cmdsForPatterns.filter((c) => c.method === "Fetch.enable")
        const latestPatterns = enableCmds[enableCmds.length - 1]?.params?.patterns as Array<
          { readonly urlPattern?: string }
        >
        assert.isUndefined(latestPatterns.find((p) => p.urlPattern === "https://cdn.test/*.{js,css}"))
        assert.isDefined(latestPatterns.find((p) => p.urlPattern === "https://example.com/items/{123}"))

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-multi",
            request: { url: "https://example.com/multi-header", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch",
            responseStatusCode: 200,
            responseHeaders: [
              { name: "X-Multi", value: "first" },
              { name: "X-Multi", value: "second" }
            ]
          },
          sessionId
        )
        assert.strictEqual(yield* Deferred.await(seenMultiHeader), "first, second")

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-defect",
            request: { url: "https://example.com/defect", method: "GET", headers: {} },
            frameId: "frame-1",
            resourceType: "Fetch"
          },
          sessionId
        )
        const defectContinue = yield* Deferred.await(continuedDefect)
        assert.strictEqual(defectContinue.requestId, "req-defect")
      }).pipe(Intercept.withRoutes(routes), Page.withIsolated(), Effect.provide(mock.layer))
    }))

  it.effect("withRoutes and withContextRoutes preserve outer Scope and clean up on inner effect exit", () =>
    Effect.gen(function*() {
      const fulfilled = yield* Deferred.make<Record<string, unknown>>()
      const ctxAborted = yield* Deferred.make<Record<string, unknown>>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(fulfilled, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.failRequest") {
          Deferred.doneUnsafe(ctxAborted, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const result = yield* Effect.gen(function*() {
          const pageId = yield* Page.id
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-with-routes",
              request: { url: "https://example.com/api/scoped", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            mock.sessionForTarget(pageId)
          )
          const params = yield* Deferred.await(fulfilled)
          return params.responseCode
        }).pipe(
          Intercept.withRoutes(
            Intercept.route(
              "**/api/scoped",
              () =>
                Effect.map(
                  ApiToken,
                  (token) =>
                    Intercept.text("ok", { status: 202 }).pipe(Intercept.setHeader("x-token", Redacted.make(token)))
                )
            )
          ),
          Page.withIsolated()
        )
        assert.strictEqual(result, 202)

        const cmdsAfterPage = yield* mock.sentCommands
        assert.isDefined(cmdsAfterPage.find((c) => c.method === "Fetch.disable"))

        // Context-level withContextRoutes preserves caller's Scope and cleans up when inner effect exits
        const outerScopeReleased = yield* Deferred.make<string>()
        const outerScope = yield* Scope.make()
        yield* Effect.gen(function*() {
          yield* Effect.gen(function*() {
            const pageId = yield* Page.id
            mock.pushEvent(
              "Fetch.requestPaused",
              {
                requestId: "req-ctx-with-routes",
                request: { url: "https://tracker.example/pixel.js", method: "GET", headers: {} },
                frameId: "frame-2",
                resourceType: "Script"
              },
              mock.sessionForTarget(pageId)
            )
            const params = yield* Deferred.await(ctxAborted)
            assert.strictEqual(params.requestId, "req-ctx-with-routes")
          }).pipe(
            Page.withNew,
            Intercept.withContextRoutes(Intercept.block(/tracker\.example/))
          )
          // Outer scope is still open here
          yield* Effect.addFinalizer(() => Deferred.succeed(outerScopeReleased, "closed"))
        }).pipe(Scope.provide(outerScope), BrowserContext.withNew())

        assert.isFalse(yield* Deferred.isDone(outerScopeReleased))
        yield* Scope.close(outerScope, Exit.void)
        assert.strictEqual(yield* Deferred.await(outerScopeReleased), "closed")
      }).pipe(
        Effect.provideService(ApiToken, "scoped-secret"),
        Effect.provide(mock.layer)
      )
    }))

  it.effect("allocates fresh group IDs on repeated route registrations and fails non-JSON HttpBody.raw cleanly", () =>
    Effect.gen(function*() {
      const failedIds: Array<string> = []
      const fulfilledBodies: Array<string> = []
      let seenAll = 0
      const done = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.failRequest") {
          failedIds.push(String(cmd.params?.requestId ?? ""))
          seenAll += 1
          if (seenAll === 4) Deferred.doneUnsafe(done, Effect.void)
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          fulfilledBodies.push(String(cmd.params?.body ?? ""))
          seenAll += 1
          if (seenAll === 4) Deferred.doneUnsafe(done, Effect.void)
          return { result: {} }
        }
        return undefined
      })

      // Reusable route registered twice via Layer.fresh with different services: each build must
      // allocate a fresh groupId so LIFO precedence evaluates the second registration's rules
      // (fallback -> from-second-rule-2) before the first registration's rule-1.
      const reusableRoute = Intercept.all([
        Intercept.route(
          "**/reused",
          () =>
            Effect.map(
              ApiToken,
              (token) => token === "first" ? Intercept.text("from-first-rule-1") : Intercept.fallback()
            )
        ),
        Intercept.route("**/reused", () => Effect.map(ApiToken, (token) => Intercept.text(`from-${token}-rule-2`)))
      ])
      const sharedLayer = Intercept.layer(reusableRoute)

      const circular: Record<string, unknown> = {}
      circular.self = circular

      const rawErrorRoutes = Intercept.all([
        Intercept.route("**/raw-circular", () => Intercept.body(HttpBody.raw(circular))),
        Intercept.route("**/raw-bigint", () => Intercept.body(HttpBody.raw(10n))),
        Intercept.route("**/raw-undefined", () => Intercept.body(HttpBody.raw(undefined)))
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* Layer.build(Layer.fresh(sharedLayer)).pipe(Effect.provideService(ApiToken, "first"))
            yield* Layer.build(Layer.fresh(sharedLayer)).pipe(Effect.provideService(ApiToken, "second"))
            yield* Layer.build(Intercept.layer(rawErrorRoutes))

            for (
              const [id, url] of [
                ["req-reused", "https://example.com/reused"],
                ["req-circular", "https://example.com/raw-circular"],
                ["req-bigint", "https://example.com/raw-bigint"],
                ["req-undef", "https://example.com/raw-undefined"]
              ] as const
            ) {
              mock.pushEvent(
                "Fetch.requestPaused",
                {
                  requestId: id,
                  request: { url, method: "GET", headers: {} },
                  frameId: "frame-1",
                  resourceType: "Fetch"
                },
                sessionId
              )
            }
            yield* Deferred.await(done)
          })
        )
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      assert.strictEqual(fulfilledBodies.length, 1)
      assert.strictEqual(Buffer.from(fulfilledBodies[0], "base64").toString("utf8"), "from-second-rule-2")
      assert.deepStrictEqual(failedIds.sort(), ["req-bigint", "req-circular", "req-undef"])
    }))

  it.effect("preserves replace-headers semantics across action combinators and does not mutate RegExp.lastIndex", () =>
    Effect.gen(function*() {
      const continued = yield* Deferred.make<Record<string, unknown>>()
      const fulfilled = yield* Deferred.make<Record<string, unknown>>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.continueRequest") {
          Deferred.doneUnsafe(continued, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(fulfilled, Effect.succeed(cmd.params ?? {}))
          return { result: {} }
        }
        return undefined
      })

      const statefulReqRe = /\/api\/replace/g
      statefulReqRe.lastIndex = 7
      const statefulRespRe = /\/api\/resp/g
      statefulRespRe.lastIndex = 5

      const routes = Intercept.all([
        Intercept.modifyRequestHeaders(statefulReqRe, (headers) => Headers.remove(headers, "x-secret")).pipe(
          Intercept.middleware((_req, next) =>
            Effect.map(next, (action) =>
              action._tag === "Fallback"
                ? action.pipe(
                  Intercept.setHeader("x-added", "1"),
                  Intercept.setHeaders({ "x-extra": "2", "x-temp": "bye" }),
                  Intercept.removeHeader("x-temp"),
                  Intercept.withUrl("https://api.example.com/api/replace?v=2"),
                  Intercept.withMethod("POST"),
                  Intercept.withPostData("ok")
                )
                : action)
          )
        ),
        Intercept.modifyResponse(statefulRespRe, () => Intercept.text("ok-resp"))
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* Effect.gen(function*() {
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-replace",
              request: {
                url: "https://api.example.com/api/replace",
                method: "GET",
                headers: { "x-secret": "drop-me", "x-keep": "yes" }
              },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            sessionId
          )
          const contParams = yield* Deferred.await(continued)
          assert.strictEqual(contParams.url, "https://api.example.com/api/replace?v=2")
          assert.strictEqual(contParams.method, "POST")
          assert.strictEqual(decodeBase64Utf8(contParams.postData), "ok")
          const hdrs = contParams.headers as Array<{ name: string; value: string }>
          assert.isUndefined(hdrs.find((h) => h.name.toLowerCase() === "x-secret"))
          assert.isUndefined(hdrs.find((h) => h.name.toLowerCase() === "x-temp"))
          assert.isDefined(hdrs.find((h) => h.name.toLowerCase() === "x-keep" && h.value === "yes"))
          assert.isDefined(hdrs.find((h) => h.name.toLowerCase() === "x-added" && h.value === "1"))
          assert.isDefined(hdrs.find((h) => h.name.toLowerCase() === "x-extra" && h.value === "2"))

          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-resp",
              request: { url: "https://api.example.com/api/resp", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch",
              responseStatusCode: 200,
              responseHeaders: []
            },
            sessionId
          )
          yield* Deferred.await(fulfilled)
        }).pipe(Intercept.withRoutes(routes))
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      assert.strictEqual(statefulReqRe.lastIndex, 7)
      assert.strictEqual(statefulRespRe.lastIndex, 5)
    }))

  it.effect("matches withStage(withFilter(...), 'response') and wildcards inside brace expansions", () =>
    Effect.gen(function*() {
      const actions: Array<{ readonly method: string; readonly requestId: string }> = []
      const lastDone = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (
          cmd.method === "Fetch.failRequest" ||
          cmd.method === "Fetch.continueRequest" ||
          cmd.method === "Fetch.continueResponse" ||
          cmd.method === "Fetch.fulfillRequest"
        ) {
          const requestId = String(cmd.params?.requestId ?? "")
          actions.push({ method: cmd.method, requestId })
          if (requestId === "req-resp-post") {
            Deferred.doneUnsafe(lastDone, Exit.void)
          }
          return { result: {} }
        }
        return undefined
      })

      const filteredPost = InternalIntercept.withFilter(
        "https://api.example.com/*",
        (req) => req.method === "POST"
      )
      const routes = Intercept.all([
        Intercept.block("{*.png,*.jpg}"),
        Intercept.block("https://example.com/{a?b,c*d}"),
        Intercept.modifyResponse(filteredPost, () => Intercept.text("intercepted-post"))
      ])

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* Effect.gen(function*() {
          // 1. Wildcards inside {*.png,*.jpg}
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-png",
              request: { url: "https://cdn.example.com/img/logo.png", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Image"
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-jpg",
              request: { url: "https://cdn.example.com/photo.jpg", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Image"
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-js",
              request: { url: "https://cdn.example.com/app.js", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Script"
            },
            sessionId
          )

          // 2. Wildcards (? and *) inside {a?b,c*d}
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-qmark",
              request: { url: "https://example.com/axb", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-qmark-miss",
              request: { url: "https://example.com/ab", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            sessionId
          )

          // 3. withStage(withFilter(...), "response") matches POST at response stage, NOT GET or request stage
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-stage-post",
              request: { url: "https://api.example.com/items", method: "POST", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch"
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-resp-get",
              request: { url: "https://api.example.com/items", method: "GET", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch",
              responseStatusCode: 200,
              responseHeaders: []
            },
            sessionId
          )
          mock.pushEvent(
            "Fetch.requestPaused",
            {
              requestId: "req-resp-post",
              request: { url: "https://api.example.com/items", method: "POST", headers: {} },
              frameId: "frame-1",
              resourceType: "Fetch",
              responseStatusCode: 200,
              responseHeaders: []
            },
            sessionId
          )

          yield* Deferred.await(lastDone)
        }).pipe(Intercept.withRoutes(routes))
      }).pipe(Page.withIsolated(), Effect.provide(mock.layer))

      assert.deepStrictEqual(actions, [
        { method: "Fetch.failRequest", requestId: "req-png" },
        { method: "Fetch.failRequest", requestId: "req-jpg" },
        { method: "Fetch.continueRequest", requestId: "req-js" },
        { method: "Fetch.failRequest", requestId: "req-qmark" },
        { method: "Fetch.continueRequest", requestId: "req-qmark-miss" },
        { method: "Fetch.continueRequest", requestId: "req-stage-post" },
        { method: "Fetch.continueResponse", requestId: "req-resp-get" },
        { method: "Fetch.fulfillRequest", requestId: "req-resp-post" }
      ])
    }))

  it.effect("rolls back externalEntries on syncExternal failure and interrupts in-flight handler fibers when interception disables", () =>
    Effect.gen(function*() {
      let failNextEnable = true
      const handlerStarted = yield* Deferred.make<void>()
      const handlerInterrupted = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.enable" && failNextEnable) {
          failNextEnable = false
          return { error: { code: -32000, message: "Fetch.enable failed" } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        // 1. Failing context-level Intercept.withContextRoutes rolls back externalEntries so subsequent
        //    page-level routes do not inherit the failed context rule
        const ctxFail = yield* Effect.void.pipe(
          Intercept.withContextRoutes(Intercept.block("*/should-not-stick")),
          expectBrowserReason("ProtocolError")
        )
        assert.strictEqual(ctxFail.code, -32000)

        // 2. In-flight handlePaused fiber is forked in listenerScope (not pageScope),
        //    so disabling interception interrupts the hanging handler cleanly
        const routeScope = yield* Scope.make()
        yield* Layer.buildWithScope(
          Intercept.layer(
            Intercept.route(
              "*/hang",
              () =>
                Effect.uninterruptibleMask((restore) =>
                  Deferred.succeed(handlerStarted, undefined).pipe(
                    Effect.andThen(restore(Effect.never)),
                    Effect.onInterrupt(() => Deferred.succeed(handlerInterrupted, undefined).pipe(Effect.asVoid)),
                    Effect.as(Intercept.proceed())
                  )
                )
            )
          ),
          routeScope
        )

        // Verify failed context pattern was rolled back (only */hang sent to Fetch.enable)
        const enableCmds = (yield* mock.sentCommands).filter((c) => c.method === "Fetch.enable")
        const lastPatterns = enableCmds[enableCmds.length - 1]?.params?.patterns as
          | ReadonlyArray<{ readonly urlPattern?: string }>
          | undefined
        assert.deepStrictEqual(lastPatterns?.map((p) => p.urlPattern), ["*/hang"])

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-hang",
            request: { url: "https://app.test/hang", method: "GET", headers: {} },
            frameId: pageId,
            resourceType: "Fetch"
          },
          sessionId
        )
        yield* Deferred.await(handlerStarted)

        // Closing routeScope disables interception and must interrupt the hanging handler immediately
        yield* Scope.close(routeScope, Exit.void)
        yield* Deferred.await(handlerInterrupted)
      }).pipe(Page.withNew, BrowserContext.withNew(), Effect.provide(mock.layer))
    }))

  it.effect("applies Intercept.removeHeader on ProceedAction and FallbackAction across request and response stages", () =>
    Effect.gen(function*() {
      const continuedReqs = new Map<string, Record<string, unknown>>()
      const continuedResps = new Map<string, Record<string, unknown>>()
      const req1Done = yield* Deferred.make<void>()
      const req2Done = yield* Deferred.make<void>()
      const req3Done = yield* Deferred.make<void>()
      const respDone = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Fetch.continueRequest") {
          const params = cmd.params ?? {}
          const id = String(params.requestId ?? "")
          continuedReqs.set(id, params)
          if (id === "req-strip") Deferred.doneUnsafe(req1Done, Exit.void)
          if (id === "req-chain") Deferred.doneUnsafe(req2Done, Exit.void)
          if (id === "req-readd") Deferred.doneUnsafe(req3Done, Exit.void)
          return { result: {} }
        }
        if (cmd.method === "Fetch.continueResponse") {
          const params = cmd.params ?? {}
          const id = String(params.requestId ?? "")
          continuedResps.set(id, params)
          if (id === "resp-strip") Deferred.doneUnsafe(respDone, Exit.void)
          return { result: {} }
        }
        return undefined
      })

      const seenInNextRule: Array<Headers.Headers> = []
      const routes = Intercept.all([
        // 1. Direct ProceedAction.pipe(removeHeader) strips only the target header and preserves the rest
        Intercept.route("**/api/strip", () => Intercept.proceed().pipe(Intercept.removeHeader("X-Secret"))),
        // 2. FallbackAction.pipe(removeHeader) updates req.headers for downstream rules and survives plain proceed()
        Intercept.route("**/api/chain", () => Intercept.fallback().pipe(Intercept.removeHeader("x-drop"))),
        Intercept.route("**/api/chain", (req) => {
          seenInNextRule.push(req.headers)
          return Intercept.proceed().pipe(Intercept.setHeader("x-after", "ok"))
        }),
        // 3. removeHeader followed by setHeader re-adds the header without removing it again
        Intercept.route(
          "**/api/readd",
          () =>
            Intercept.proceed().pipe(
              Intercept.removeHeader("x-token"),
              Intercept.setHeader("x-token", "refreshed")
            )
        ),
        // 4. Response-stage ProceedAction.pipe(removeHeader) strips target response header while keeping others
        Intercept.modifyResponse(
          "**/api/resp-strip",
          () => Intercept.proceed().pipe(Intercept.removeHeader("Set-Cookie"))
        )
      ])

      const toRecord = (entries: unknown): Record<string, string> =>
        Object.fromEntries(
          ((entries as ReadonlyArray<{ readonly name: string; readonly value: string }>) ?? []).map((h) => [
            h.name.toLowerCase(),
            h.value
          ])
        )

      yield* Effect.gen(function*() {
        const pageId = yield* Page.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-strip",
            request: {
              url: "https://app.test/api/strip",
              method: "GET",
              headers: { "X-Secret": "s3cr3t", Accept: "application/json" }
            },
            frameId: pageId,
            resourceType: "Fetch"
          },
          sessionId
        )
        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-chain",
            request: {
              url: "https://app.test/api/chain",
              method: "GET",
              headers: { "x-drop": "gone", "x-keep": "stay" }
            },
            frameId: pageId,
            resourceType: "Fetch"
          },
          sessionId
        )
        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "req-readd",
            request: {
              url: "https://app.test/api/readd",
              method: "GET",
              headers: { "x-token": "old", "x-keep": "stay" }
            },
            frameId: pageId,
            resourceType: "Fetch"
          },
          sessionId
        )
        mock.pushEvent(
          "Fetch.requestPaused",
          {
            requestId: "resp-strip",
            request: { url: "https://app.test/api/resp-strip", method: "GET", headers: {} },
            frameId: pageId,
            resourceType: "Fetch",
            responseStatusCode: 200,
            responseHeaders: [
              { name: "Content-Type", value: "application/json" },
              { name: "Set-Cookie", value: "sid=123" }
            ]
          },
          sessionId
        )

        yield* Deferred.await(req1Done)
        yield* Deferred.await(req2Done)
        yield* Deferred.await(req3Done)
        yield* Deferred.await(respDone)

        assert.deepStrictEqual(toRecord(continuedReqs.get("req-strip")?.headers), {
          accept: "application/json"
        })
        assert.strictEqual(seenInNextRule.length, 1)
        assert.isUndefined(seenInNextRule[0]["x-drop"])
        assert.strictEqual(seenInNextRule[0]["x-keep"], "stay")
        assert.deepStrictEqual(toRecord(continuedReqs.get("req-chain")?.headers), {
          "x-keep": "stay",
          "x-after": "ok"
        })
        assert.deepStrictEqual(toRecord(continuedReqs.get("req-readd")?.headers), {
          "x-keep": "stay",
          "x-token": "refreshed"
        })
        assert.deepStrictEqual(toRecord(continuedResps.get("resp-strip")?.responseHeaders), {
          "content-type": "application/json"
        })
      }).pipe(Intercept.withRoutes(routes), Page.withIsolated(), Effect.provide(mock.layer))
    }))
})
