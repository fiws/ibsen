import type { SandboxAppId } from "./sandboxApps.ts"

export type ScenarioId = "locators" | "intercept" | "play" | "strict-mode" | "bidi"

export interface DemoScenario {
  readonly id: ScenarioId
  readonly label: string
  readonly description: string
  readonly appId: SandboxAppId
  readonly code: string
}

export const DEMO_SCENARIOS: ReadonlyArray<DemoScenario> = [
  {
    id: "locators",
    label: "Locators & Schema",
    description: "Compose locators, assert with Expect, and decode page data with Schema.",
    appId: "shop",
    code: `const searchInput = Locator.role("searchbox")
const addButton = Locator.role("button", { name: "Add to cart" })
const placeOrder = Locator.role("button", { name: "Place order" })
const cartCount = Locator.testId("cart-count")
const statusBanner = Locator.role("status")

const Summary = Schema.Struct({
  title: Schema.String,
  visibleCards: Schema.Int,
  cartCount: Schema.String,
  status: Schema.String
})

const program = Effect.gen(function*() {
  yield* Locator.fill(searchInput, "Effect")
  yield* Locator.click(addButton)
  yield* Expect.text(cartCount, "1")

  yield* Locator.fill(searchInput, "Mug")
  yield* Locator.click(addButton)
  yield* Expect.text(cartCount, "2")

  yield* Locator.clear(searchInput)
  yield* Locator.click(placeOrder)
  yield* Expect.text(statusBanner, /confirmed/)

  const summary = yield* Page.evaluate(Summary, () => ({
    title: document.title,
    visibleCards: document.querySelectorAll('[data-testid="product-card"]:not([hidden])').length,
    cartCount: document.querySelector('[data-testid="cart-count"]')?.textContent ?? "0",
    status: document.querySelector('[role="status"]')?.textContent?.trim() ?? ""
  }))

  yield* Console.log(summary)
})`
  },
  {
    id: "intercept",
    label: "Network Intercept",
    description: "Mock JSON endpoints and block assets with a scoped Intercept layer.",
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
    description: "Hold an in-flight POST /api/orders request, assert the loading state, then fulfill it.",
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
    description: "Catch a StrictModeError when 3 Delete buttons match, then narrow with Locator.filter.",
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
    description: "Send raw WebDriver BiDi commands to set a cookie, reload, locate DOM nodes, and act on them.",
    appId: "shop",
    code: `const program = Effect.gen(function*() {
  const context = yield* TinyBrowser.bidiContext

  // 1. Inject a cookie via BiDi storage.setCookie and reload
  yield* TinyBrowser.send(Bidi.Storage.setCookie, {
    cookie: {
      name: "promo",
      value: { type: "string", value: "VIP 20% OFF" },
      domain: "demo.kurogo.dev",
      path: "/"
    },
    partition: { type: "context", context }
  })
  yield* TinyBrowser.send(Bidi.BrowsingContext.reload, {
    context,
    wait: "complete"
  })

  // 2. Locate product cards natively via BiDi locateNodes
  const { nodes } = yield* TinyBrowser.send(Bidi.BrowsingContext.locateNodes, {
    context,
    locator: { type: "css", value: '[data-testid="product-card"]' }
  })

  // 3. Highlight the first card and click its button via its BiDi sharedId
  const firstCard = nodes[0]
  const clicked = yield* TinyBrowser.send(Bidi.Script.callFunction, {
    target: { context },
    functionDeclaration: \`(card) => {
      card.style.borderColor = "#3b5bdb"
      card.style.boxShadow = "0 0 0 2px rgba(59, 91, 219, 0.25)"
      card.querySelector("button").click()
      return document.querySelector('[data-testid="cart-count"]').textContent
    }\`,
    arguments: [{ sharedId: firstCard.sharedId }],
    awaitPromise: false
  })

  const { cookies } = yield* TinyBrowser.send(Bidi.Storage.getCookies, {
    partition: { type: "context", context }
  })
  yield* Console.log({
    locatedCards: nodes.length,
    cartCount: clicked.type === "success" ? clicked.result.value : null,
    cookies: cookies.map((c) => c.name + "=" + c.value.value)
  })
})`
  }
]

export const getScenarioById = (id: ScenarioId): DemoScenario =>
  DEMO_SCENARIOS.find((s) => s.id === id) ?? DEMO_SCENARIOS[0]!
