import { assert, describe, it } from "@effect/vitest"
import * as Option from "effect/Option"
import * as path from "node:path"
import { AppRoute, homeHref, moduleHref, referenceHref } from "../src/domain/Routes.ts"
import { searchDocs } from "../src/domain/Search.ts"
import { buildDocsSiteData } from "../vite/docsPlugin.ts"

const repoRoot = path.resolve(import.meta.dirname, "../../..")

describe("AppRoute", () => {
  it("parses and prints home, reference, module, subpath module, and 404 routes", () => {
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/"))._tag, "Home")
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
    assert.strictEqual(referenceHref("kurogo-testing"), "/reference#kurogo-testing")
    assert.strictEqual(moduleHref("testing/Play", "open"), "/modules/testing/Play#open")
  })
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
  it("parses README and all @effect/docgen modules with fixed source links and highlighted code", async () => {
    const data = await buildDocsSiteData(repoRoot)

    assert.strictEqual(data.packageName, "kurogo")
    assert.isTrue(data.modules.length >= 30)
    assert.isTrue(data.palette.length > 0)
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
