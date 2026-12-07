/**
 * Demonstrates declarative `Intercept.all` / `mockHtml` / `route` / `block`
 * policies with ambient Effect services and `Redacted` secrets, `Dialog.layer`,
 * `Page.layerConsoleLogger`, race-free `Page.expectEvent`, and context-scoped
 * init scripts.
 *
 * Run from the repository root:
 *   pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/02-network-interception-and-events.ts
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Context, Effect, Layer, Option, Redacted } from "effect"
import { Browser, BrowserContext, Chromium, Dialog, Intercept, Locator, Page } from "kurogo"

class ApiToken extends Context.Service<ApiToken, Redacted.Redacted<string>>()("example/ApiToken") {}

const output = Locator.css("#output")
const hydratedOutput = output.pipe(Locator.filter({ hasText: "hydrate" }))
const askButton = Locator.role("button", { name: "Ask" })

const appHtml = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Intercept Demo</title></head>
  <body>
    <img src="https://app.test/banner.png" alt="banner" />
    <pre id="output">loading...</pre>
    <button id="ask">Ask</button>
    <script>
      console.info("booting with env:", window.__APP_ENV__)
      fetch("/api/tasks")
        .then((res) => res.json())
        .then((data) => {
          document.getElementById("output").textContent = JSON.stringify(data)
          console.log("loaded tasks:", data.items.length)
        })

      document.getElementById("ask").addEventListener("click", () => {
        const answer = window.prompt("Confirm environment?", "staging")
        console.log("dialog answer:", answer)
      })
    </script>
  </body>
</html>`

// Composable route table preserving static matchers for native protocol pushdown.
const appRoutes = Intercept.all([
  // Synthetically serve the HTML document so same-origin `/api/tasks` works offline.
  Intercept.mockHtml("https://app.test/", appHtml),
  // Route handlers can yield ambient Effect services (`ApiToken` here) and pipe response modifiers.
  Intercept.route("https://app.test/api/tasks", () =>
    Effect.gen(function*() {
      const token = yield* ApiToken
      return Intercept.jsonUnsafe({
        items: ["hydrate", "render", "verify"]
      }).pipe(Intercept.setHeader("x-served-with-token", token))
    }))
])

// Static Layer composition for page-scoped policies: routes, dialogs, and console logging.
const pagePolicies = Layer.mergeAll(
  Intercept.layer(appRoutes),
  Dialog.layer((dialog) =>
    dialog.type === "prompt"
      ? Dialog.accept(Redacted.make("production"))
      : Dialog.dismiss
  ),
  Page.layerConsoleLogger
)

const runPage = Effect.gen(function*() {
  const nav = yield* Page.goto("https://app.test/", { waitUntil: "load" })
  if (Option.isSome(nav)) {
    yield* Console.log(`Document status: ${nav.value.status} (ok=${nav.value.ok})`)
  }

  yield* hydratedOutput.pipe(Locator.waitFor("visible"))
  const rendered = yield* output.pipe(Locator.innerText)
  yield* Console.log(`Rendered JSON: ${rendered}`)

  // Race-free `Page.expectEvent` subscribes eagerly before clicking the button.
  const answerLog = yield* askButton.pipe(
    Locator.click,
    Page.expectEvent("console", (msg) => msg.text.includes("dialog answer:"))
  )
  yield* Console.log(`Observed prompt result -> ${answerLog.text}`)
}).pipe(
  Effect.provide(pagePolicies)
)

const program = runPage.pipe(
  Page.withNew,
  // Runs before document scripts on every navigation in this context.
  BrowserContext.withInitScript((env: string) => {
    ;(globalThis as { __APP_ENV__?: string }).__APP_ENV__ = env
  }, "production"),
  // Abort all image requests across the entire context.
  Intercept.withContextRoute(Intercept.block({ resourceType: "image" })),
  BrowserContext.withNew({ colorScheme: "dark" }),
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provideService(ApiToken, Redacted.make("demo-secret-token")),
  Effect.provide(Chromium.layerLaunch()),
  Effect.provide(NodeServices.layer)
)

NodeRuntime.runMain(program)
