import type { SandboxAppId } from "./sandboxApps.ts"

export type ScenarioId = "locators" | "intercept" | "play" | "strict-mode" | "bidi"

export interface DemoScenario {
  readonly id: ScenarioId
  readonly label: string
  readonly shortLabel: string
  readonly badge: string
  readonly description: string
  readonly appId: SandboxAppId
  readonly code: string
}

export const DEMO_SCENARIOS: ReadonlyArray<DemoScenario> = [
  {
    id: "locators",
    label: "Locators & Schema",
    shortLabel: "Locators",
    badge: "Locator · Page.evaluate · Expect",
    description:
      "Compose unbound locators, auto-wait for actions, assert with Expect, and extract Schema-validated data from TinyBrowser WASM.",
    appId: "shop",
    code: `const searchInput = Locator.role("searchbox")
const addButton = Locator.role("button", { name: "Add to cart" })
const cartCount = Locator.testId("cart-count")

const Summary = Schema.Struct({
  title: Schema.String,
  visibleCards: Schema.Int,
  cartCount: Schema.String
})

const program = Effect.gen(function*() {
  yield* Locator.fill(searchInput, "Effect")
  yield* Locator.click(addButton)
  yield* Expect.text(cartCount, "1")

  const summary = yield* Page.evaluate(Summary, () => ({
    title: document.title,
    visibleCards: document.querySelectorAll('[data-testid="product-card"]:not([hidden])').length,
    cartCount: document.querySelector('[data-testid="cart-count"]')?.textContent ?? "0"
  }))

  yield* Console.log(summary)
})`
  },
  {
    id: "intercept",
    label: "Network Intercept",
    shortLabel: "Intercept",
    badge: "Intercept.all · Intercept.layer",
    description: "Compose real WebDriver BiDi network mocks and request blocking as a scoped Effect Layer on the page.",
    appId: "shop",
    code: `const syncButton = Locator.role("button", { name: "Sync catalog" })
const syncedItems = Locator.testId("synced-items")
const placeOrder = Locator.role("button", { name: "Place order" })
const statusBanner = Locator.role("status")

const routes = Intercept.all([
  Intercept.mockJson("**/api/items", {
    items: ["alpha", "beta", "gamma"]
  }),
  Intercept.block("**/assets/*.png"),
  Intercept.mockJson("**/api/orders*", {
    orderId: "ord_mock_99"
  })
])

const program = Effect.gen(function*() {
  yield* Locator.click(syncButton)
  yield* Expect.text(syncedItems, /alpha/)
  yield* Expect.text(Locator.css("#banner-status"), "banner.png: blocked")

  yield* Locator.click(placeOrder)
  yield* Expect.text(statusBanner, "Order ord_mock_99 confirmed")
  yield* Console.log({ synced: ["alpha", "beta", "gamma"], orderId: "ord_mock_99" })
}).pipe(Effect.provide(Intercept.layer(routes)))`
  },
  {
    id: "play",
    label: "Play: Network Gate",
    shortLabel: "Play Gate",
    badge: "Play.make · Network.define · Expect",
    description:
      "Hold a real in-flight POST /api/orders request over BiDi, assert the disabled loading button while paused, inspect the held request, then fulfill it.",
    appId: "shop",
    code: `const addKurogo = Locator.testId("product-card").pipe(
  Locator.filter({ hasText: "Kurogo Field Guide" }),
  Locator.find(Locator.role("button", { name: "Add to cart" }))
)
const submitButton = Locator.role("button", { name: "Place order" })
const statusBanner = Locator.role("status")

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders*",
  response: Schema.Struct({ orderId: Schema.String })
})

const program = Effect.scoped(
  Effect.gen(function*() {
    const play = yield* Play.make({
      timeout: "6 seconds",
      hold: [CreateOrder],
      failOnPageError: true
    })

    yield* play.click(addKurogo)
    yield* play.click(submitButton)
    yield* play.expect(Locator.role("button", { name: "Placing order..." })).toBeDisabled()

    const req = yield* play.network.expectExact(CreateOrder)
    yield* Console.log({ heldMethod: req.method, heldUrl: req.url })

    yield* play.network.fulfillJson(req, { orderId: "ord_123" })
    yield* play.expect(statusBanner).toHaveText("Order ord_123 confirmed")
  })
)`
  },
  {
    id: "strict-mode",
    label: "Strict Mode & Recovery",
    shortLabel: "Strict Mode",
    badge: "BrowserError · Effect.catchReason",
    description:
      "Trigger a real StrictModeError on 3 matching Delete buttons, recover with Effect.catchReason, and narrow with Locator.filter.",
    appId: "tasks",
    code: `const anyDeleteButton = Locator.role("button", { name: "Delete" })
const targetDeleteButton = Locator.role("listitem").pipe(
  Locator.filter({ hasText: "Mock /api/orders" }),
  Locator.find(Locator.role("button", { name: "Delete" }))
)
const remaining = Locator.testId("remaining-count")

const program = Effect.gen(function*() {
  yield* Locator.click(anyDeleteButton).pipe(
    Effect.catchReason("BrowserError", "StrictModeError", (err) =>
      Effect.gen(function*() {
        yield* Console.log({
          caught: err._tag,
          matches: err.count,
          action: "Narrowing with Locator.filter({ hasText })"
        })
        yield* Locator.click(targetDeleteButton)
      })
    )
  )

  yield* Expect.text(remaining, "1")
  yield* Console.log({ remainingTasks: 1, recovered: true })
})`
  },
  {
    id: "bidi",
    label: "Raw BiDi Protocol",
    shortLabel: "Raw BiDi",
    badge: "TinyBrowser.send · kurogo/bidi-protocol",
    description:
      "Drop down to typed W3C WebDriver BiDi commands directly against the ambient TinyBrowser WASM session.",
    appId: "shop",
    code: `const program = Effect.gen(function*() {
  const status = yield* TinyBrowser.send(Bidi.Session.status)
  const tree = yield* TinyBrowser.send(Bidi.BrowsingContext.getTree, {})
  const context = yield* TinyBrowser.bidiContext

  const evaluated = yield* TinyBrowser.send(Bidi.Script.evaluate, {
    expression: "document.title + ' · ' + navigator.userAgent",
    target: { context },
    awaitPromise: false
  })

  const png = yield* Page.screenshot()

  yield* Console.log({
    status,
    contexts: tree.contexts.map((c) => ({ id: c.context, url: c.url })),
    evaluated: evaluated.type === "success" ? evaluated.result : evaluated,
    screenshotBytes: png.byteLength
  })
})`
  }
]

export const getScenarioById = (id: ScenarioId): DemoScenario =>
  DEMO_SCENARIOS.find((s) => s.id === id) ?? DEMO_SCENARIOS[0]!
