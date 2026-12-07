/**
 * Demonstrates managed `BrowserPool` configuration (`withDefaultContext`,
 * `withPageSetup`, `withPage`), purely ambient CDP escape hatches
 * (`Chromium.send` with `kurogo/cdp-protocol`), concurrent isolated pages,
 * PDF rendering, and selective `BrowserError` recovery with `Effect.catchReason`.
 *
 * Run from the repository root:
 *   pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/03-cdp-and-concurrent-pages.ts
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Schema } from "effect"
import { Browser, BrowserPool, Chromium, Locator, Page } from "kurogo"
import * as Emulation from "kurogo/cdp-protocol/Emulation"
import * as Performance from "kurogo/cdp-protocol/Performance"

const PageSummary = Schema.Struct({
  label: Schema.String,
  title: Schema.String,
  timezoneOffset: Schema.Int,
  domNodeCount: Schema.Int
})

const missingBanner = Locator.css(".does-not-exist").pipe(Locator.describe("optional banner"))

const targets = [
  { label: "tokyo", timezoneId: "Asia/Tokyo", heading: "Tokyo Dashboard" },
  { label: "london", timezoneId: "Europe/London", heading: "London Dashboard" }
] as const

const inspectTarget = Effect.fnUntraced(
  function*(target: (typeof targets)[number]) {
    // Purely ambient CDP escape hatch (`R = Frame.Frame`) — works inside `BrowserPool.withPage`.
    yield* Chromium.send(Emulation.setTimezoneOverride, {
      timezoneId: target.timezoneId
    })

    yield* Page.setContent(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>${target.heading}</title></head>
  <body>
    <main>
      <h1>${target.heading}</h1>
      <p>Isolated pooled page with timezone override: ${target.timezoneId}</p>
    </main>
  </body>
</html>`)

    // Selective recovery from a `TimeoutError` inside `BrowserError`.
    const optionalBanner = yield* missingBanner.pipe(
      Locator.innerText,
      Browser.withDefaultTimeout("250 millis"),
      Effect.catchReason(
        "BrowserError",
        "TimeoutError",
        (err) => Effect.succeed(`skipped (${err.operation} timed out)`)
      )
    )

    const summary = yield* Page.evaluate(
      PageSummary,
      (label: string) => ({
        label,
        title: document.title,
        timezoneOffset: new Date("2026-06-01T12:00:00Z").getTimezoneOffset(),
        domNodeCount: document.querySelectorAll("*").length
      }),
      target.label
    )

    const metrics = yield* Chromium.send(Performance.getMetrics)
    const pdfBytes = yield* Page.pdf({ printBackground: true })

    return {
      summary,
      optionalBanner,
      metricCount: metrics.metrics.length,
      pdfBytes: pdfBytes.byteLength
    }
  },
  BrowserPool.withPage()
)

// Configure shared pool defaults and per-page setup declaratively at the Layer level.
const poolLayer = Chromium.layerPool({ min: 1, max: 1, maxPagesPerBrowser: 4 }).pipe(
  BrowserPool.withDefaultContext({ viewport: { width: 1024, height: 768 } }),
  BrowserPool.withPageSetup(Chromium.send(Performance.enable))
)

const program = Effect.gen(function*() {
  const results = yield* Effect.forEach(targets, inspectTarget, {
    concurrency: 2
  })

  for (const result of results) {
    yield* Console.log(JSON.stringify(result))
  }
}).pipe(
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provide(poolLayer),
  Effect.provide(NodeServices.layer)
)

NodeRuntime.runMain(program)
