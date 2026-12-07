import { assert, describe, it } from "@effect/vitest"
import * as Cddl from "@kurogo/bidi-generator/Cddl"
import * as Generator from "@kurogo/bidi-generator/Generator"
import { Result } from "effect"

const byName = (files: ReadonlyArray<Generator.GeneratedFile>): ReadonlyMap<string, string> =>
  new Map(files.map((file) => [file.name, file.content]))

const sampleRemoteCddl = `
; Sample W3C WebDriver BiDi remote CDDL
EmptyParams = { Extensible }
Extensible = (*text => any)
js-uint = 0..9007199254740991

SessionCommand = (
  session.New //
  session.Status
)

NetworkCommand = (
  network.ContinueWithAuth
)

session.New = (
  method: "session.new",
  params: session.NewParameters
)

session.NewParameters = {
  ? alwaysMatch: session.CapabilityRequest,
  ? session.ExtraCaps,
  ? context: browsingContext.BrowsingContext,
  Extensible
}

session.CapabilityRequest = {
  ? browserName: text,
  ? maxRetries: (js-uint .ge 1) .default 3,
  ? ratio: 0.0..1.0,
  ? nested: { ? inner: text },
  ? literalKind: "undefined" / "null",
  Extensible
}

session.ExtraCaps = (
  proxyHost: text,
  proxyPort: 0...65536
)

session.Status = (
  method: "session.status",
  params: { Extensible }
)

browsingContext.BrowsingContext = text

network.ContinueWithAuth = (
  method: "network.continueWithAuth",
  params: network.ContinueWithAuthParameters
)

network.ContinueWithAuthParameters = {
  request: text,
  (network.ContinueWithAuthCredentials // network.ContinueWithAuthNoCredentials),
  ? (tagA: text // tagB: number)
}

network.ContinueWithAuthCredentials = (
  action: "provideCredentials",
  username: text
)

network.ContinueWithAuthNoCredentials = (
  action: "default" / "cancel"
)

script.Mapping = [*[text / script.Primitive, script.Primitive]]
script.Primitive = { type: "string", value: text } / { type: "null" }
script.Attributes = { *text => text }
`

const sampleLocalCddl = `
EmptyResult = { Extensible }

BrowsingContextEvent = (
  browsingContext.Load
)

session.NewResult = {
  sessionId: text
}

session.StatusResult = {
  ready: bool,
  message: text
}

network.ContinueWithAuthResult = EmptyResult

browsingContext.Load = (
  method: "browsingContext.load",
  params: browsingContext.NavigationInfo
)

browsingContext.NavigationInfo = {
  context: browsingContext.BrowsingContext,
  url: text
}
`

describe("@kurogo/bidi-generator", () => {
  describe("Cddl.parse", () => {
    it("parses ranges, controls, choices, tuples, index signatures, and comments", () => {
      const parsed = Cddl.parse(sampleRemoteCddl)
      assert.isTrue(Result.isSuccess(parsed))
      if (Result.isSuccess(parsed)) {
        const names = parsed.success.rules.map((r) => r.name)
        assert.include(names, "session.NewParameters")
        assert.include(names, "network.ContinueWithAuthParameters")
        assert.include(names, "script.Mapping")
      }
    })

    it("reports line and column on syntax errors and rejects empty group choices", () => {
      const parsed = Cddl.parse("ok = text\nbad = {\n  unterminated: \"abc\n}")
      assert.isTrue(Result.isFailure(parsed))
      if (Result.isFailure(parsed)) {
        assert.strictEqual(parsed.failure._tag, "CddlParseError")
        assert.strictEqual(parsed.failure.line, 3)
      }

      const emptyBranch = Cddl.parse("bad = (a: text // )")
      assert.isTrue(Result.isFailure(emptyBranch))
      if (Result.isFailure(emptyBranch)) {
        assert.include(emptyBranch.failure.message, "Empty group choice")
      }
    })

    it("fails on unexpected characters", () => {
      const parsed = Cddl.parse("bad = @nope")
      assert.isTrue(Result.isFailure(parsed))
      if (Result.isFailure(parsed)) {
        assert.include(parsed.failure.message, "@")
      }
    })
  })

  describe("Cddl.extractFromSpec", () => {
    it("extracts multi-module CDDL blocks regardless of attribute order or extra classes", () => {
      const spec = `
        <pre data-cddl-module="remote-cddl, local-cddl" class="highlight cddl">
          <span>Common.Id = text</span>
          Common.Pair = { *text =&gt; any }
        </pre>
        <pre class="cddl" data-cddl-module="remote-cddl">
          SessionCommand = (session.Status)
        </pre>
      `
      const extracted = Cddl.extractFromSpec(spec)
      assert.include(extracted["remote-cddl"], "Common.Id = text")
      assert.include(extracted["remote-cddl"], "Common.Pair = { *text => any }")
      assert.include(extracted["remote-cddl"], "SessionCommand = (session.Status)")
      assert.include(extracted["local-cddl"], "Common.Id = text")
      assert.notInclude(extracted["local-cddl"], "SessionCommand")
    })
  })

  describe("Generator.generate", () => {
    it("generates typed modules with Extensible index signatures, commands, events, and exactOptionalPropertyTypes", () => {
      const generated = Generator.generate([sampleRemoteCddl, sampleLocalCddl], {
        importExtension: "ts"
      })
      assert.isTrue(Result.isSuccess(generated))
      if (Result.isFailure(generated)) return

      const files = byName(generated.success)
      assert.isTrue(files.has("Session.ts"))
      assert.isTrue(files.has("Network.ts"))
      assert.isTrue(files.has("BrowsingContext.ts"))
      assert.isTrue(files.has("Script.ts"))
      assert.isTrue(files.has("index.ts"))

      const session = files.get("Session.ts")!
      // Optional embedded group expands with `| undefined` for exactOptionalPropertyTypes
      assert.include(session, "readonly proxyHost?: string | undefined")
      assert.include(session, "readonly proxyPort?: number | undefined")
      // Extensible emits `[key: string]: unknown` so vendor capabilities work
      assert.include(session, "readonly [key: string]: unknown")
      // Nested object containing `undefined` or `"undefined"` literal must still append outer `| undefined`
      assert.include(session, "readonly literalKind?: \"undefined\" | \"null\" | undefined")
      assert.include(session, "  readonly nested?: {\n    readonly inner?: string | undefined\n  } | undefined")
      // Reserved JS keyword `new` becomes `new$` with pure annotations for tree-shaking
      assert.include(
        session,
        "export const new$: Bidi.Command<\"session.new\", NewParameters, NewResult> = /*#__PURE__*/ (/*#__PURE__*/ Bidi.command<NewParameters, NewResult>())(\"session.new\")"
      )
      // Inline `{ Extensible }` params maps to `void`
      assert.include(
        session,
        "export const status: Bidi.Command<\"session.status\", void, StatusResult> = /*#__PURE__*/ (/*#__PURE__*/ Bidi.command<void, StatusResult>())(\"session.status\")"
      )

      const network = files.get("Network.ts")!
      // Union intersected with object MUST be parenthesized, and optional multi-branch group stays optional
      assert.include(
        network,
        "export type ContinueWithAuthParameters = (ContinueWithAuthCredentials | ContinueWithAuthNoCredentials) & ("
      )
      assert.include(network, "| Readonly<Record<string, never>>)")
      // EmptyResult maps to `void`
      assert.include(
        network,
        "export const continueWithAuth: Bidi.Command<\"network.continueWithAuth\", ContinueWithAuthParameters, void>"
      )

      const bc = files.get("BrowsingContext.ts")!
      assert.include(
        bc,
        "export const load: Bidi.Event<\"browsingContext.load\", NavigationInfo> = /*#__PURE__*/ (/*#__PURE__*/ Bidi.event<NavigationInfo>())(\"browsingContext.load\")"
      )

      const script = files.get("Script.ts")!
      assert.include(script, "export type Mapping = ReadonlyArray<readonly [string | Primitive, Primitive]>")
      assert.include(script, "readonly [key: string]: string")

      const barrel = files.get("index.ts")!
      assert.include(barrel, "export * as Session from \"./Session.ts\"")
    })

    it("emits transitive type-only dependencies when filtering modules case-insensitively", () => {
      const filtered = Generator.generate([sampleRemoteCddl, sampleLocalCddl], {
        modules: ["session"],
        importExtension: "ts"
      })
      assert.isTrue(Result.isSuccess(filtered))
      if (Result.isFailure(filtered)) return

      const files = byName(filtered.success)
      // Session references browsingContext.BrowsingContext, so BrowsingContext.ts must be emitted as a type-only dependency
      assert.deepStrictEqual(Array.from(files.keys()).sort(), ["BrowsingContext.ts", "Session.ts", "index.ts"])
      const depBc = files.get("BrowsingContext.ts")!
      assert.include(depBc, "export type BrowsingContext = string")
      assert.notInclude(depBc, "export const load")
      // Only requested modules are exported in the barrel
      const barrel = files.get("index.ts")!
      assert.include(barrel, "export * as Session")
      assert.notInclude(barrel, "BrowsingContext")

      // Case-insensitive lookup for multi-word camelCase module name
      const ci = Generator.generate([sampleRemoteCddl, sampleLocalCddl], {
        modules: ["browsingcontext"],
        barrel: false
      })
      assert.isTrue(Result.isSuccess(ci))
      if (Result.isSuccess(ci)) {
        assert.deepStrictEqual(ci.success.map((f) => f.name), ["BrowsingContext.ts"])
      }
    })

    it("rejects unknown modules and conflicting duplicate rules", () => {
      const unknown = Generator.generate([sampleRemoteCddl], { modules: ["DoesNotExist"] })
      assert.isTrue(Result.isFailure(unknown))
      if (Result.isFailure(unknown)) {
        assert.strictEqual(unknown.failure._tag, "GeneratorError")
        assert.include(unknown.failure.message, "DoesNotExist")
      }

      const conflict = Generator.generate(["foo.Bar = text", "foo.Bar = number"])
      assert.isTrue(Result.isFailure(conflict))
      if (Result.isFailure(conflict)) {
        assert.strictEqual(conflict.failure._tag, "GeneratorError")
        assert.include(conflict.failure.message, "Conflicting duplicate")
      }
    })

    it("resolves multi-hop and cyclic empty rules and avoids leaking unused type imports", () => {
      const cddl = `
        EmptyParams = { Extensible }
        EmptyResult = { Extensible }
        Extensible = (*text => any)

        FooCommand = (foo.MultiHop // foo.Cyclic)
        foo.MultiHop = (method: "foo.multiHop", params: foo.ParamsAliasA)
        foo.ParamsAliasA = foo.ParamsAliasB
        foo.ParamsAliasB = EmptyParams
        foo.MultiHopResult = foo.ResultAliasA
        foo.ResultAliasA = EmptyResult

        foo.Cyclic = (method: "foo.cyclic", params: foo.CycleA)
        foo.CycleA = foo.CycleB
        foo.CycleB = foo.CycleA

        foo.Alias = { bar.G }
        foo.Wrap = { nested: { bar.Plain, Extensible } }
        bar.G = (baz.M, x: text)
        bar.Plain = (a: text)
        baz.M = { a: text }
      `
      const generated = Result.getOrThrow(Generator.generate([cddl], { importExtension: "ts", barrel: false }))
      const foo = byName(generated).get("Foo.ts")!

      assert.include(
        foo,
        "export const multiHop: Bidi.Command<\"foo.multiHop\", void, void> = /*#__PURE__*/ Bidi.command(\"foo.multiHop\")"
      )
      assert.notInclude(foo, "MultiHopResult")
      assert.include(foo, "export const cyclic: Bidi.Command<\"foo.cyclic\", CycleA, void>")
      assert.include(foo, "import type * as Bar from \"./Bar.ts\"")
      assert.notInclude(foo, "import type * as Baz from \"./Baz.ts\"")
      assert.include(foo, "export type Alias = Bar.G")

      const nestedOnly = Result.getOrThrow(
        Generator.generate([
          `Extensible = (*text => any)
           foo.Wrap = { nested: { bar.Plain, Extensible } }
           bar.Plain = (a: text)`
        ], { importExtension: "ts", barrel: false })
      )
      assert.notInclude(byName(nestedOnly).get("Foo.ts")!, "import type * as Bar")
    })
  })
})
