import { Context, Effect, Schema, type Scope } from "effect"
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { type BrowserPool, Dialog, type Frame, Intercept, type Page } from "kurogo"
import { type Play, Workbench } from "kurogo/testing"
import { describe, expect, it } from "tstyche"

class RouteDep extends Context.Service<RouteDep, string>()("typetest/WorkbenchRouteDep") {}
class DialogDep extends Context.Service<DialogDep, string>()("typetest/WorkbenchDialogDep") {}
class FailureDep extends Context.Service<FailureDep, number>()("typetest/WorkbenchFailureDep") {}
class ForeignHost extends Context.Service<ForeignHost, { readonly kind: "foreign" }>()("typetest/ForeignHost") {}

const Msg = UiSchema.TaggedEnum({ Clicked: {}, Done: {} })

class SaveCmd extends Command.Service<SaveCmd>()(
  "typetest/SaveCmd",
  { args: {}, success: Msg }
) {}

class FocusCmd extends Command.Service<FocusCmd>()(
  "typetest/FocusCmd",
  { args: {}, success: Msg }
) {}

const HtmlComp = Html.component({
  name: "HtmlComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: ($, m) =>
    Msg.match(m, {
      Clicked: () => $.run(SaveCmd.make({})),
      Done: () => true
    }),
  view: (h, saved) => h.button.on("click", Msg.Clicked()).children(saved ? "saved" : "save")
})

const HostOnlyComp = Html.component({
  name: "HostOnlyComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: () => true,
  view: (h) => h.button.children("ok")
})

const GenericComp = Component.define({
  name: "GenericComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: () => true,
  view: (h) => h.el("button").children("ok")
})

interface ForeignElements extends View.Elements {
  readonly Host: ForeignHost
  readonly Elements: { readonly box: { readonly Props: {}; readonly Events: {} } }
}

declare const foreignCase: Case.Case<
  Component.Members<"Foreign", {}, boolean, never, never, never, ForeignElements, never>,
  never
>

const htmlCases = Case.make(HtmlComp, {
  ready: { layer: SaveCmd.toLayer(() => Effect.succeed(Msg.Done())) },
  missingService: {}
})

const hostCases = Case.make(HostOnlyComp, {
  needsHtmlHost: { layer: FocusCmd.toLayer(() => Effect.map(Html.Host, () => Msg.Done())) }
})

const genericCases = Case.make(GenericComp, {
  ready: {}
})

declare const anyCase: Case.Case<Case.AnyComponent, never>
declare const maybeUrl: string | undefined

describe("kurogo/testing Workbench types", () => {
  it("infers Workbench requirement from options.url presence", () => {
    expect(Workbench.make(htmlCases.ready)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | Page.Page | Scope.Scope>
    >()
    expect(Workbench.make(htmlCases.ready, { failOnPageError: true })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | Page.Page | Scope.Scope>
    >()
    expect(Workbench.make(htmlCases.ready, { url: undefined })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | Page.Page | Scope.Scope>
    >()
    expect(Workbench.make(htmlCases.ready, { url: maybeUrl })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | Page.Page | Scope.Scope>
    >()
    expect(Workbench.make(htmlCases.ready, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()
    expect(Workbench.make("HtmlComp/ready", { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Page.Page | Scope.Scope>
    >()

    expect(Workbench.open(htmlCases.ready)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | BrowserPool.BrowserPool | Scope.Scope>
    >()
    expect(Workbench.open(htmlCases.ready, { url: maybeUrl })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Workbench.Workbench | BrowserPool.BrowserPool | Scope.Scope>
    >()
    expect(
      Workbench.open(htmlCases.ready, {
        url: "http://127.0.0.1:5173",
        context: { viewport: { width: 1280, height: 720 } }
      })
    ).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope>
    >()
  })

  it("propagates setup option requirements while excluding Page and Frame", () => {
    const route = Intercept.route(
      "**/api/save",
      () => Effect.map(RouteDep, (token) => Intercept.fulfill({ body: token }))
    )
    const dialogHandler: Dialog.Handler<DialogDep | Page.Page | Frame.Frame> = () =>
      Effect.map(DialogDep, (text) => Dialog.accept(text))

    expect(
      Workbench.open(htmlCases.ready, {
        url: "http://127.0.0.1:5173",
        routes: route,
        dialogs: dialogHandler,
        onFailure: () => Effect.asVoid(FailureDep)
      })
    ).type.toBe<
      Effect.Effect<
        Play.Play,
        Play.PlayError,
        BrowserPool.BrowserPool | Scope.Scope | RouteDep | DialogDep | FailureDep
      >
    >()
  })

  it("accepts Html.Host, generic, and erased Case inputs and rejects unprovided services or foreign hosts", () => {
    expect(Workbench.url(htmlCases.ready, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(hostCases.needsHtmlHost, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(genericCases.ready, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(anyCase, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url("HtmlComp/ready", "http://127.0.0.1:5173")).type.toBe<string>()

    expect(Workbench.open(hostCases.needsHtmlHost, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope>
    >()
    expect(Workbench.open(genericCases.ready, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool | Scope.Scope>
    >()

    expect(Workbench.url).type.not.toBeCallableWith(htmlCases.missingService, "http://127.0.0.1:5173")
    expect(Workbench.open).type.not.toBeCallableWith(htmlCases.missingService, { url: "http://127.0.0.1:5173" })
    expect(Workbench.make).type.not.toBeCallableWith(htmlCases.missingService)

    expect(Workbench.url).type.not.toBeCallableWith(foreignCase, "http://127.0.0.1:5173")
    expect(Workbench.open).type.not.toBeCallableWith(foreignCase, { url: "http://127.0.0.1:5173" })
  })

  it("rejects raw html option on Workbench.open and Workbench.make", () => {
    expect(Workbench.open).type.not.toBeCallableWith(htmlCases.ready, { url: "http://127.0.0.1:5173", html: "<div/>" })
    expect(Workbench.make).type.not.toBeCallableWith(htmlCases.ready, { url: "http://127.0.0.1:5173", html: "<div/>" })
  })
})
