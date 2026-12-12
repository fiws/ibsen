import { assert, describe, it } from "@effect/vitest"
import { createTinyBrowser } from "@tinybrowser/wasm"
import { instantiate } from "@tinybrowser/wasm/instantiate"
import { createNodeModuleLoader, createNodeWasi } from "@tinybrowser/wasm/node"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as path from "node:path"
import { preparePlaygroundSource, runPlaygroundProgram } from "../src/demo/codeRunner.ts"
import { SANDBOX_APPS } from "../src/demo/sandboxApps.ts"
import { DEMO_SCENARIOS, getScenarioById } from "../src/demo/scenarios.ts"
import { tokenizeTs } from "../src/demo/syntaxHighlight.ts"
import { createVirtualTransport, type DemoEvent } from "../src/demo/tinyBrowserRuntime.ts"
import { AppRoute, homeHref, moduleHref, playgroundHref, referenceHref } from "../src/domain/Routes.ts"
import { searchDocs } from "../src/domain/Search.ts"
import { buildDocsSiteData } from "../vite/docsPlugin.ts"

const repoRoot = path.resolve(import.meta.dirname, "../../..")

describe("AppRoute", () => {
  it("parses and prints home, playground, reference, module, subpath module, and 404 routes", () => {
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/"))._tag, "Home")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/playground"))._tag, "Playground")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/reference"))._tag, "Reference")

    const browser = Option.getOrThrow(AppRoute.parse("/modules/Browser"))
    assert.strictEqual(browser._tag, "Module")
    if (browser._tag === "Module") {
      assert.strictEqual(browser.params["*"], "Browser")
    }

    const play = Option.getOrThrow(AppRoute.parse("/modules/testing/Play"))
    assert.strictEqual(play._tag, "Module")
    if (play._tag === "Module") {
      assert.strictEqual(play.params["*"], "testing/Play")
    }

    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/missing/page"))._tag, "NotFound")
    assert.strictEqual(homeHref("quick-start"), "/#quick-start")
    assert.strictEqual(playgroundHref(), "/playground")
    assert.strictEqual(referenceHref("kurogo-testing"), "/reference#kurogo-testing")
    assert.strictEqual(moduleHref("testing/Play", "open"), "/modules/testing/Play#open")
  })
})

describe("InteractiveDemo helpers", () => {
  it("defines 5 valid scenarios backed by sandbox apps", () => {
    assert.strictEqual(DEMO_SCENARIOS.length, 5)
    for (const scenario of DEMO_SCENARIOS) {
      assert.isDefined(SANDBOX_APPS[scenario.appId])
      assert.strictEqual(getScenarioById(scenario.id).id, scenario.id)
      assert.include(scenario.code, "const program =")
    }
  })

  it("strips optional imports, export keywords, and as const assertions", () => {
    const raw = `
import { Effect } from "effect"
import { Locator } from "kurogo"

export const roles = ["button"] as const
export const program = Effect.void
`
    const prepared = preparePlaygroundSource(raw)
    assert.strictEqual(prepared.split("\n").length, raw.split("\n").length)
    assert.notInclude(prepared, "import ")
    assert.notInclude(prepared, "export const")
    assert.notInclude(prepared, "as const")
    assert.include(prepared, "const program = Effect.void")
  })

  it("tokenizes TypeScript keywords, modules, strings, and comments without dropping text", () => {
    const src = `// demo\nconst x = TinyBrowser.send(Bidi.Session.status)`
    const tokens = tokenizeTs(src)
    assert.strictEqual(tokens.map((t) => t.text).join(""), src)
    assert.isTrue(tokens.some((t) => t.kind === "cmt"))
    assert.isTrue(tokens.some((t) => t.kind === "kw" && t.text === "const"))
    assert.isTrue(tokens.some((t) => t.kind === "type" && t.text === "TinyBrowser"))
    assert.isTrue(tokens.some((t) => t.kind === "type" && t.text === "Bidi"))
  })

  it("runs all 5 curated scenarios end-to-end against real @tinybrowser/wasm over WebDriver BiDi", async () => {
    const wasmBrowser = await createTinyBrowser({
      instantiate,
      module: createNodeModuleLoader(import.meta.resolve("@tinybrowser/wasm/core.wasm")),
      wasi: createNodeWasi(),
      transport: createVirtualTransport(() => "light")
    })

    try {
      const failures: Array<string> = []
      for (const scenario of DEMO_SCENARIOS) {
        const events: Array<DemoEvent> = []
        const gatedLines: Array<number | null> = []
        const app = SANDBOX_APPS[scenario.appId]
        const lineCount = scenario.code.split("\n").length
        const result = await Effect.runPromise(
          runPlaygroundProgram({
            code: scenario.code,
            baseUrl: "https://demo.kurogo.dev",
            initialUrl: app.url,
            wasmBrowser,
            captureScreenshots: scenario.id === "bidi",
            waitForStepGate: (_label, line) =>
              Effect.sync(() => {
                gatedLines.push(line)
              }),
            onEvent: (ev) => {
              events.push(ev)
            }
          })
        )

        if (!result.ok) {
          failures.push(`${scenario.id}: ${result.errorTitle ?? ""} — ${result.errorDetail ?? ""}`)
          continue
        }
        assert.isTrue(gatedLines.length >= 3, `Scenario "${scenario.id}" captured step lines`)
        assert.isTrue(
          gatedLines.every((l) => l !== null && l >= 1 && l <= lineCount),
          `Scenario "${scenario.id}" resolved valid editor line numbers: ${JSON.stringify(gatedLines)}`
        )
        assert.isTrue(events.some((e) => e._tag === "BidiFrame"), `Scenario "${scenario.id}" emitted BiDi frames`)
        assert.isTrue(events.some((e) => e._tag === "ConsoleLogged"), `Scenario "${scenario.id}" logged output`)
        if (scenario.id === "bidi") {
          assert.isTrue(
            events.some((e) => e._tag === "Screenshot" && e.dataUrl.startsWith("data:image/png;base64,")),
            "Raw BiDi scenario captured real TinyBrowser WASM PNG screenshot"
          )
          const output = events
            .filter((e): e is Extract<DemoEvent, { readonly _tag: "ConsoleLogged" }> => e._tag === "ConsoleLogged")
            .map((e) => e.text)
            .join("\n")
          assert.include(output, "\"locatedCards\": 3")
          assert.include(output, "\"cartCount\": \"1\"")
          assert.include(output, "promo=VIP 20% OFF")
        }
      }
      assert.deepStrictEqual(failures, [])
    } finally {
      wasmBrowser.dispose()
    }
  }, 60_000)
})

describe("searchDocs", () => {
  const sample = [
    {
      id: "module:testing/Play",
      title: "Play",
      subtitle: "kurogo/testing · module",
      kind: "module" as const,
      path: "/modules/testing/Play",
      hash: null,
      keywords: "testing/Play kurogo/testing Scoped browser play cursor"
    },
    {
      id: "symbol:testing/Play:play-interface",
      title: "Play",
      subtitle: "Play · Models",
      kind: "symbol" as const,
      path: "/modules/testing/Play",
      hash: "play-interface",
      keywords: "Play kurogo/testing models interface"
    },
    {
      id: "symbol:Browser:withdefaultcontext",
      title: "withDefaultContext",
      subtitle: "Browser · Combinators",
      kind: "symbol" as const,
      path: "/modules/Browser",
      hash: "withdefaultcontext",
      keywords: "Browser kurogo combinators default context options"
    },
    {
      id: "guide:installation",
      title: "Installation",
      subtitle: "Guide",
      kind: "guide" as const,
      path: "/",
      hash: "installation",
      keywords: "guide readme Installation"
    }
  ]

  it("prioritizes exact module matches over symbols and filters multi-token queries", () => {
    const playResults = searchDocs(sample, "play")
    assert.strictEqual(playResults[0]?.id, "module:testing/Play")
    assert.strictEqual(playResults[1]?.id, "symbol:testing/Play:play-interface")

    const multiToken = searchDocs(sample, "browser default context")
    assert.strictEqual(multiToken.length, 1)
    assert.strictEqual(multiToken[0]?.id, "symbol:Browser:withdefaultcontext")

    const empty = searchDocs(sample, "   ")
    assert.deepStrictEqual(empty.map((item) => item.id), ["module:testing/Play"])
  })
})

describe("buildDocsSiteData", () => {
  it("parses README and all @effect/docgen modules with fixed source links, interactive demo TOC, and highlighted code", async () => {
    const data = await buildDocsSiteData(repoRoot)

    assert.strictEqual(data.packageName, "kurogo")
    assert.isTrue(data.modules.length >= 30)
    assert.isTrue(data.palette.length > 0)
    assert.strictEqual(data.guide.toc[0]?.id, "interactive-demo")
    assert.isTrue(data.searchIndex.some((item) => item.path === "/playground"))
    assert.deepStrictEqual(
      data.groups.map((group) => group.label),
      ["kurogo", "kurogo/testing", "kurogo/bidi", "kurogo/cdp"]
    )

    const cdpClient = data.modulesBySlug["cdp/CdpClient"]
    assert.isDefined(cdpClient)
    assert.strictEqual(
      cdpClient.sourceUrl,
      "https://github.com/fiws/kurogo/tree/main/packages/kurogo/src/cdp/CdpClient.ts"
    )
    const makeExport = cdpClient.categories
      .flatMap((category) => category.exports)
      .find((entry) => entry.name === "make")
    assert.isDefined(makeExport)
    assert.include(makeExport.sourceUrl ?? "", "/packages/kurogo/src/cdp/CdpClient.ts#L")
    assert.isNotNull(makeExport.signature)

    const browser = data.modulesBySlug["Browser"]
    assert.isDefined(browser)
    assert.isTrue(browser.categories.every((cat) => /^[A-Z]/.test(cat.name)))
    assert.isTrue(browser.toc.some((entry) => entry.depth === 2 && entry.mono === false))
    assert.isTrue(browser.toc.some((entry) => entry.depth === 3 && entry.mono === true))
  })
})
