# kurogo

Effect-native browser automation and end-to-end testing for Chromium (CDP), Firefox (WebDriver BiDi), and TinyBrowser (WebDriver BiDi). It drives a local or remote browser directly (no Playwright or Puppeteer required) with `Scope`-managed lifecycles, reusable locators, and `Schema`-validated evaluation.

[API Documentation](https://fiws.github.io/kurogo/)

## Installation

```sh
pnpm add kurogo effect
```

Local browser launching also requires an Effect platform layer such as `@effect/platform-node`:

```sh
pnpm add @effect/platform-node
```

## Quick start

Local launching works with an existing Chrome, Chromium, Edge, Firefox, or TinyBrowser installation and a platform layer such as `NodeServices.layer` from `@effect/platform-node`.

```ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Schema } from "effect"
import { Browser, Chromium, Locator, Page } from "kurogo"

const Summary = Schema.Struct({
  title: Schema.String,
  links: Schema.Int
})

const searchInput = Locator.role("searchbox")
const submitButton = Locator.role("button", { name: "Search" })

const browserLayer = Layer.provide(Chromium.layerLaunch(), NodeServices.layer)

const program = Effect.gen(function*() {
  yield* Page.goto("https://example.com")
  yield* Locator.fill(searchInput, "effect")
  yield* Locator.click(submitButton)

  const summary = yield* Page.evaluate(Summary, () => ({
    title: document.title,
    links: document.querySelectorAll("a").length
  }))

  yield* Console.log(summary)
}).pipe(
  Page.withIsolated({ viewport: { width: 1280, height: 800 } }),
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provide(browserLayer)
)

NodeRuntime.runMain(program)
```

Executables are discovered automatically from `PATH`, standard OS locations, and (for TinyBrowser) local `node_modules/.bin/tinybrowser`. Override discovery with `executablePath`, `channel`, or environment variables (`CHROME_PATH`, `CHROMIUM_PATH`, `GOOGLE_CHROME_BIN` for Chromium; `FIREFOX_PATH`, `FIREFOX_BIN` for Firefox; `TINYBROWSER_PATH`, `TINYBROWSER_BINARY`, `TINYBROWSER_BIN`, `TINYBROWSER_INSTALL_DIR` for TinyBrowser).

## How it works

- **Scoped services, not stateful objects.** `Browser`, `BrowserContext`, `Page`, `Frame`, and `BrowserPool` are opaque Effect services. Opening a page provides both `Page` and `Frame` (bound to the main frame) and closes the tab, context, or browser automatically when the enclosing `Scope` finishes or is interrupted.
- **Unbound, reusable locators.** Locators are plain values that auto-wait and resolve against whichever `Frame` is in context. Define them once at module scope and reuse them across pages, tests, and nested iframes (via `Frame.within`).
- **Declarative page policies.** Attach network routes (`Intercept`) and JavaScript dialog handlers (`Dialog`) as layers or scoped wrappers. Handlers are regular Effects, so they can yield your own services directly.
- **Typed errors.** Operations fail with `BrowserError` wrapping a discriminated `reason` (such as `TimeoutError`, `NavigationError`, `ActionabilityError`, or `StrictModeError`), which can be caught selectively with `Effect.catchReason`.

## Network interception and dialogs

Compose routes into a table and attach them alongside dialog handlers as a layer on the page:

```ts
import { Effect, Layer } from "effect"
import { Dialog, Intercept, Page } from "kurogo"

const routes = Intercept.all([
  Intercept.mockJson("http://localhost:3000/api/items", { items: ["alpha", "beta"] }),
  Intercept.block({ resourceType: "image" })
])

const pageSetup = Layer.mergeAll(
  Intercept.layer(routes),
  Dialog.layerAutoDismiss
)

const run = Effect.gen(function*() {
  yield* Page.goto("http://localhost:3000")
}).pipe(Effect.provide(pageSetup))
```

Use `Intercept.route` when a response depends on request details or ambient Effect services, or `Intercept.layerContext` to intercept across every tab in a `BrowserContext`. Static matchers are pushed down to the browser protocol when supported so unrelated traffic isn't paused.

## Testing with `@effect/vitest`

`BrowserPool` pairs directly with `@effect/vitest`'s `layer` / `it.layer`. Share one browser process across a suite while each test runs inside `BrowserPool.withPage(...)`, which opens a fresh isolated incognito context and tab, runs any configured setup, provides `Page` and `Frame`, and tears both down when the test exits.

```ts
import { NodeServices } from "@effect/platform-node"
import { layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { BrowserPool, Chromium, Dialog, Locator } from "kurogo"
import { Expect } from "kurogo/testing"

const addToCartButton = Locator.role("button", { name: "Add to cart" })
const cartCount = Locator.testId("cart-count")

const poolLayer = Chromium.layerPool().pipe(
  BrowserPool.withDefaultContext({ viewport: { width: 1280, height: 800 } }),
  BrowserPool.withPageSetup(Dialog.layerAutoDismiss),
  Layer.provide(NodeServices.layer)
)

layer(poolLayer, { excludeTestServices: true, concurrent: true })("checkout", (it) => {
  it.effect("loads the homepage", () => BrowserPool.withPage(Expect.title("Shop"), "http://localhost:3000"))

  it.effect("adds an item to the cart", () =>
    Effect.gen(function*() {
      yield* Locator.click(addToCartButton)
      yield* Expect.text(cartCount, "1")
    }).pipe(BrowserPool.withPage("http://localhost:3000/items/1")))
})
```

Notes when running against real Chromium, Firefox, or TinyBrowser:

- Pass `excludeTestServices: true` on `layer(...)` (or use `it.live`) so polling, timeouts, and pool idle timers use the live Effect clock instead of Vitest's `TestClock`.
- Pass `timeout` (for example `timeout: "30 seconds"`) on `layer(...)` if cold-starting the browser in CI can exceed Vitest's default hook timeout.
- `concurrent: true` is safe to enable; `max` and `maxPagesPerBrowser` bound how many browser processes and tabs run at once.

### Multi-step flows with `Play`

For interactive flows that need `Schema`-typed network gates, dialog expectations, deterministic browser clocks, or failure transcripts with pinned call-site stack traces, acquire a scoped `Play` cursor from `kurogo/testing` with `Play.open(...)` (or `Play.make(...)` on an existing `Page`):

```ts
import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { BrowserPool, Chromium, Locator, Page } from "kurogo"
import { Dialogs, Network, Play } from "kurogo/testing"

const submitButton = Locator.role("button", { name: "Place order" })
const statusBanner = Locator.role("status")

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders",
  body: Schema.Struct({ quantity: Schema.Int }),
  response: Schema.Struct({ orderId: Schema.String })
})

const SummarySchema = Schema.Struct({ items: Schema.Int, status: Schema.String })

const poolLayer = Chromium.layerPool().pipe(
  BrowserPool.withDefaultContext({
    baseUrl: "http://localhost:3000",
    viewport: { width: 1280, height: 800 }
  }),
  Layer.provide(NodeServices.layer)
)

layer(poolLayer, { excludeTestServices: true, concurrent: true })("orders", (it) => {
  it.effect("submits an order after confirmation", () =>
    Effect.gen(function*() {
      const play = yield* Play.open({
        url: "/checkout",
        timeout: "5 seconds",
        hold: [CreateOrder],
        failOnPageError: true
      })

      yield* play.dialogs.expect({
        match: { type: "confirm", message: /place order/i },
        action: Dialogs.accept()
      })

      yield* play.click(submitButton)
      yield* play.expect(submitButton).toBeDisabled()

      const req = yield* play.network.expectExact(CreateOrder)
      assert.strictEqual(req.body.quantity, 1)

      yield* play.network.fulfillJson(req, { orderId: "ord_123" })

      yield* play.expect.all(
        play.expect(statusBanner).toHaveText("Order ord_123 confirmed"),
        play.expect(statusBanner).toBeInViewport()
      )

      yield* play.expect.poll(
        Page.evaluate(
          SummarySchema,
          () => ({ items: 1, status: document.querySelector("[role=status]")?.textContent ?? "" })
        ),
        (summary) => {
          assert.strictEqual(summary.items, 1)
          assert.include(summary.status, "ord_123")
        }
      )
    }))
})
```

When a test finishes cleanly, `Play` verifies that no held network request was left unresolved across any page (unless marked with `play.network.keepPending`), no expected dialog went unconsumed, and no fatal page or console error occurred. If the test already failed, those checks are skipped so the original error isn't masked, and `onFailure` hooks receive a `FailureContext` with pre-release snapshots of `pendingRequests`, `pageErrors`, and `consoleErrors`.

Key behaviors in `kurogo/testing`:

- **Relative URLs with native pushdown.** Relative string `url` patterns in `Network.define` (such as `"/api/orders"` or `"/api/orders/*"`) resolve against the context's `baseUrl` when attached via `hold` or `record`, preserving glob syntax (`*`, `?`, `{a,b}`) and native `urlPattern` pushdown (prefer them over `"**"` prefixes, which disable native pushdown).
- **Exact `HeldRequest` handles.** `play.network.expect` and single-definition `play.network.expectExact` return a `HeldRequest` handle; pass it to `resolve`, `fulfillJson`, or `keepPending` to target that exact in-flight request (including out-of-order concurrent responses) without re-decoding its body schema.
- **Page-scoped network and `keepPending`.** Cursor `play.network` operations (`hold` and `record`) are scoped to the cursor's page across `inPopup`, `inTab`, and `asPersona` (while an explicit `HeldRequest` can still be settled from another cursor of the same `Play`). Requests marked `keepPending` are excluded from `expectExact` and `expectNone` by default (pass `{ includeKept: true }` to include them).
- **Effectful `poll` assertions.** `Expect.poll` and `play.expect.poll` accept synchronous (`boolean | void`) or `Effect`-returning `check` callbacks and reject `Promise`s at compile time and runtime.

### Testing `effect/ui` cases (`Workbench`)

Reuse `effect/ui` `Case` definitions served by `DevToolsVite`'s `/__workbench/` route with the same `Play` API. `Workbench.open` (or `Workbench.make` on an existing `Page`) navigates to `/__workbench/<Component>/<key>?bare`, waits for `#root[data-workbench-ready]`, and returns a `Play` cursor:

```ts
import { NodeServices } from "@effect/platform-node"
import { layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Chromium, Locator } from "kurogo"
import { Workbench } from "kurogo/testing"
import { TodoItemCases } from "../src/TodoItem.cases.ts"

const testLayer = Layer.merge(
  Layer.provide(Chromium.layerPool(), NodeServices.layer),
  Workbench.layer("http://127.0.0.1:5173")
)

layer(testLayer, { excludeTestServices: true })("TodoItem", (it) => {
  it.effect("renders saved state", () =>
    Effect.gen(function*() {
      const play = yield* Workbench.open(TodoItemCases.saved, { failOnPageError: true })
      yield* play.expect(Locator.role("button")).toBeVisible()
      yield* play.expect(Locator.role("button")).toHaveText("saved")
    }))
})
```

You can also pass `url` inline to omit `Workbench.layer`, pass a `"<Component>/<key>"` string to avoid importing browser-only `.cases.ts` files in Node, or set `bare: false` / `waitForReady: false` (paired with `Workbench.readyLocator`) when testing the DevTools overlay or held view transitions. Note that `DevToolsVite.plugin` does not apply when `process.env.VITEST` is set; run Vite outside Vitest or override its `apply` hook if starting it inside a test suite.

## Browsers and raw protocol access

- **Chromium**: Launches over `--remote-debugging-pipe` (no open TCP port or WebSocket needed) via `Chromium.layerLaunch` or `Chromium.layerPool`. Connect directly to a WebSocket debugger URL with `Chromium.layerWebSocket` (requires `Socket.WebSocketConstructor`), or use `Chromium.layerConnect` for HTTP `/json/version` discovery (requires `HttpClient.HttpClient` and `Socket.WebSocketConstructor`).
- **Firefox**: Launches with WebDriver BiDi over a loopback WebSocket via `Firefox.layerLaunch` or `Firefox.layerPool`, or connects remotely via `Firefox.layerConnect` / `Firefox.layerWebSocket`. Because BiDi uses WebSockets, provide `Socket.layerWebSocketConstructorGlobal` from `effect/socket` alongside your platform layer.
- **TinyBrowser**: Launches a scoped `tinybrowser daemon serve` process over WebDriver BiDi via `TinyBrowser.layerLaunch` or `TinyBrowser.layerPool`, or connects to an existing daemon via `TinyBrowser.layerConnect` / `TinyBrowser.layerWebSocket`. Provide `Socket.layerWebSocketConstructorGlobal` alongside your platform layer. To connect to a running TinyBrowser daemon over CDP instead, use `Chromium.layerConnect`.

When you need a protocol command that isn't wrapped at a high level, drop down to `kurogo/cdp-protocol` or `kurogo/bidi-protocol` directly against the ambient frame:

```ts
import { Chromium } from "kurogo"
import * as Emulation from "kurogo/cdp-protocol/Emulation"

const setTokyoTimezone = Chromium.send(Emulation.setTimezoneOverride, {
  timezoneId: "Asia/Tokyo"
})
```

`Firefox.send` and `TinyBrowser.send` work the same way for WebDriver BiDi commands. All three modules also expose accessors for the underlying client (`cdp` / `bidi`) and frame session/context (`cdpSession` / `bidiContext`).

### Run a smoke test against a remote Chromium

Set `CHROME_CDP_URL` to the full browser-level WebSocket URL supplied by the browser owner. For a hosted example, see [creating a CDP URL for a virtual browser](https://cloudbrowser.tv/virtual-browser). Treat the URL as a credential.

This Node.js example connects over CDP without an HTTP discovery step. It opens a fresh context and reads a page title without navigating to an external site.

```ts
import { Effect, Layer } from "effect"
import { Socket } from "effect/socket"
import { Chromium, Page } from "kurogo"

const endpoint = process.env.CHROME_CDP_URL
if (!endpoint) throw new Error("Set CHROME_CDP_URL to the browser's WebSocket URL")

const browser = Chromium.layerWebSocket(endpoint).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal)
)

const smokeTest = Effect.gen(function*() {
  yield* Page.setContent("<title>Kurogo CDP smoke test</title><h1>Ready</h1>")
  return yield* Page.title
}).pipe(Page.withIsolated({ acceptDownloads: false }), Effect.provide(browser))

console.log(await Effect.runPromise(smokeTest))
```

When the effect exits, `Page.withIsolated` closes its page and context. The connection closes at the end of the layer scope, and the remote browser and its existing tabs stay open.

## Modules

### `kurogo`

| Module                                 | Purpose                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `Browser`                              | Browser service, default timeouts, and multi-persona sessions             |
| `BrowserClock`                         | Fake and paused browser clocks                                            |
| `BrowserContext`                       | Isolated incognito contexts, cookies, storage state, and init scripts     |
| `BrowserPool`                          | Bounded pools of browsers and isolated concurrent pages                   |
| `Page`                                 | Tabs, navigation, screenshots, PDFs, events, popups, and named tabs       |
| `Frame`                                | Document evaluation and scoping into nested iframes                       |
| `Locator`                              | Auto-waiting element selectors, actions, queries, and element screenshots |
| `Intercept`                            | Declarative network routing, mocking, blocking, and header/response edits |
| `Dialog`                               | Handlers for `alert`, `confirm`, `prompt`, and `beforeunload` dialogs     |
| `Download`                             | Capturing and saving file downloads                                       |
| `FileChooser`                          | Supplying files to native file chooser dialogs                            |
| `Keyboard` / `Mouse`                   | Low-level keyboard and pointer input                                      |
| `Chromium` / `Firefox` / `TinyBrowser` | Launchers, remote connectors, pools, and raw CDP/BiDi commands            |
| `BrowserError`                         | Structured error wrapper and typed failure reasons                        |

### `kurogo/testing`

| Module      | Purpose                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `Play`      | Scoped test cursor with transcripts, failure snapshots, and end-checks |
| `Expect`    | Standalone auto-retrying web assertions and `Effect`-aware `poll`      |
| `Network`   | `Schema`-typed request definitions and `HeldRequest` handles           |
| `Dialogs`   | Dialog matchers and actions for test expectations                      |
| `Workbench` | Mounts `effect/ui` `Case`s served by `DevToolsVite` as a `Play` cursor |

### Protocol & client subpaths

| Entrypoint             | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `kurogo/cdp`           | Low-level Effect CDP client, flattened session multiplexer, discovery, and transports |
| `kurogo/cdp-protocol`  | Pre-generated Chrome DevTools Protocol domain types and command/event descriptors     |
| `kurogo/bidi`          | Low-level Effect W3C WebDriver BiDi client and transport                              |
| `kurogo/bidi-protocol` | Pre-generated W3C WebDriver BiDi and Permissions types and command/event descriptors  |

Individual protocol domains can be imported directly for minimal bundle size (e.g., `kurogo/cdp-protocol/Page`, `kurogo/bidi-protocol/BrowsingContext`).

## Examples

Runnable scripts live in [`examples/`](https://github.com/fiws/kurogo/tree/main/packages/kurogo/examples) in the repository:

- `01-locators-and-extraction.ts` — form interaction, `Schema`-validated extraction, and screenshots
- `02-network-interception-and-events.ts` — route mocking with ambient services, dialog handling, and event expectations
- `03-cdp-and-concurrent-pages.ts` — pooled concurrent pages, raw CDP commands, PDFs, and `BrowserError` recovery

See [`examples/README.md`](https://github.com/fiws/kurogo/blob/main/packages/kurogo/examples/README.md) for how to run them from the repository root.
