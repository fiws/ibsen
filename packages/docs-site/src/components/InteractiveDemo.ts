import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as Subscription from "effect/ui/Subscription"
import * as UiSchema from "effect/ui/UiSchema"
import { runPlaygroundProgram } from "../demo/codeRunner.ts"
import { SANDBOX_APPS } from "../demo/sandboxApps.ts"
import { DEMO_SCENARIOS, getScenarioById } from "../demo/scenarios.ts"
import { renderHighlightedEditorCode } from "../demo/syntaxHighlight.ts"
import { DEMO_VIEWPORT } from "../demo/tinyBrowserRuntime.ts"
import { playgroundHref } from "../domain/Routes.ts"
import { CopyButton } from "./CodeBlock.ts"
import { ArrowUpRightIcon, BoltIcon, CheckIcon, PlayIcon, ResetIcon, StepIcon, StopIcon } from "./Icons.ts"

const ScenarioIdSchema = Schema.Literals(["locators", "intercept", "play", "strict-mode", "bidi"])
const InspectorTabSchema = Schema.Literals(["steps", "bidi", "network", "output"])
const RunModeSchema = Schema.Literals(["run", "step"])
const SpeedSchema = Schema.Literals(["normal", "fast"])

const HighlightRectSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number
})

const HighlightSchema = Schema.Struct({
  rects: Schema.Array(HighlightRectSchema),
  label: Schema.String,
  kind: Schema.Literals(["action", "assert", "error"]),
  clickPoint: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number }))
})

const StepEntrySchema = Schema.Struct({
  id: Schema.Number,
  kind: Schema.Literals(["action", "assert", "eval", "dialog", "network", "bidi", "error"]),
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  status: Schema.Literals(["running", "passed", "failed"]),
  durationMs: Schema.NullOr(Schema.Number)
})

const NetworkEntrySchema = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["held", "mocked", "blocked", "passthrough"]),
  statusCode: Schema.NullOr(Schema.Number),
  responsePreview: Schema.NullOr(Schema.String)
})

const BidiEntrySchema = Schema.Struct({
  id: Schema.Number,
  direction: Schema.Literals(["out", "in", "event"]),
  method: Schema.String,
  rpcId: Schema.NullOr(Schema.Number),
  preview: Schema.String,
  isError: Schema.Boolean
})

const DemoMessage = UiSchema.TaggedEnum({
  SelectedScenario: { id: ScenarioIdSchema },
  EditedCode: { code: Schema.String },
  ClickedRun: {},
  ClickedStep: {},
  ClickedStop: {},
  ClickedReset: {},
  ResetCodeOnly: {},
  ToggledSpeed: {},
  SelectedInspectorTab: { tab: InspectorTabSchema },
  EngineBooting: {},
  EngineReady: {},
  StepStarted: { entry: StepEntrySchema },
  StepFinished: {
    id: Schema.Number,
    status: Schema.Literals(["passed", "failed"]),
    durationMs: Schema.Number,
    detail: Schema.NullOr(Schema.String)
  },
  HighlightChanged: { highlight: Schema.NullOr(HighlightSchema) },
  ScreenshotCaptured: { dataUrl: Schema.String },
  NetworkUpdated: { entry: NetworkEntrySchema },
  BidiFrameReceived: { entry: BidiEntrySchema },
  ConsoleLogged: { text: Schema.String },
  WaitingForStep: { nextLabel: Schema.String },
  RunCompleted: {
    ok: Schema.Boolean,
    errorTitle: Schema.NullOr(Schema.String),
    errorDetail: Schema.NullOr(Schema.String)
  }
})

type DemoMsg = typeof DemoMessage.Type

interface LiveController {
  mode: "run" | "step"
  speed: "normal" | "fast"
  pendingStep: Deferred.Deferred<void> | null
}

const controllers = new Map<string, LiveController>()

const getController = (instanceId: string): LiveController => {
  let ctrl = controllers.get(instanceId)
  if (!ctrl) {
    ctrl = { mode: "run", speed: "normal", pendingStep: null }
    controllers.set(instanceId, ctrl)
  }
  return ctrl
}

const syncIframeTheme = (iframe: HTMLIFrameElement): void => {
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light"
  const doc = iframe.contentDocument
  if (doc?.documentElement) {
    doc.documentElement.dataset.theme = theme
  }
}

class AdvanceStepCommand extends Command.Service<AdvanceStepCommand>()("docs/demo/AdvanceStep", {
  args: {
    instanceId: Schema.String,
    continueAll: Schema.Boolean
  },
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({
        continueAll,
        instanceId
      }: {
        readonly instanceId: string
        readonly continueAll: boolean
      }) {
        const ctrl = getController(instanceId)
        if (continueAll) {
          ctrl.mode = "run"
        }
        const pending = ctrl.pendingStep
        ctrl.pendingStep = null
        if (pending) {
          yield* Deferred.succeed(pending, undefined)
        }
      })
    )
  )
}

class UpdateSpeedCommand extends Command.Service<UpdateSpeedCommand>()("docs/demo/UpdateSpeed", {
  args: { instanceId: Schema.String, speed: SpeedSchema },
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(
        function*({ instanceId, speed }: { readonly instanceId: string; readonly speed: "normal" | "fast" }) {
          getController(instanceId).speed = speed
        }
      )
    )
  )
}

const createRunStream = (params: {
  readonly instanceId: string
  readonly appUrl: string
  readonly code: string
  readonly initialMode: "run" | "step"
  readonly initialSpeed: "normal" | "fast"
}): Stream.Stream<DemoMsg> =>
  Stream.callback<DemoMsg>((queue) =>
    Effect.gen(function*() {
      const ctrl = getController(params.instanceId)
      ctrl.mode = params.initialMode
      ctrl.speed = params.initialSpeed
      ctrl.pendingStep = null

      const waitForStepGate = (label: string): Effect.Effect<void> =>
        Effect.gen(function*() {
          if (ctrl.mode === "step") {
            const gate = yield* Deferred.make<void>()
            ctrl.pendingStep = gate
            Queue.offerUnsafe(queue, DemoMessage.WaitingForStep({ nextLabel: label }))
            yield* Deferred.await(gate)
          } else {
            yield* Effect.sleep(Duration.millis(ctrl.speed === "fast" ? 10 : 180))
          }
        })

      yield* Effect.forkScoped(
        runPlaygroundProgram({
          code: params.code,
          baseUrl: "https://demo.kurogo.dev",
          initialUrl: params.appUrl,
          waitForStepGate,
          onEvent: (event) => {
            switch (event._tag) {
              case "EngineStatus":
                Queue.offerUnsafe(
                  queue,
                  event.status === "loading" ? DemoMessage.EngineBooting() : DemoMessage.EngineReady()
                )
                break
              case "StepStarted":
                Queue.offerUnsafe(queue, DemoMessage.StepStarted({ entry: event.entry }))
                break
              case "StepFinished":
                Queue.offerUnsafe(
                  queue,
                  DemoMessage.StepFinished({
                    id: event.id,
                    status: event.status,
                    durationMs: event.durationMs,
                    detail: event.detail ?? null
                  })
                )
                break
              case "Highlight":
                Queue.offerUnsafe(queue, DemoMessage.HighlightChanged({ highlight: event.highlight }))
                break
              case "Screenshot":
                Queue.offerUnsafe(queue, DemoMessage.ScreenshotCaptured({ dataUrl: event.dataUrl }))
                break
              case "NetworkUpdated":
                Queue.offerUnsafe(queue, DemoMessage.NetworkUpdated({ entry: event.entry }))
                break
              case "BidiFrame":
                Queue.offerUnsafe(queue, DemoMessage.BidiFrameReceived({ entry: event.entry }))
                break
              case "ConsoleLogged":
                Queue.offerUnsafe(queue, DemoMessage.ConsoleLogged({ text: event.text }))
                break
              case "WaitingForStep":
                Queue.offerUnsafe(queue, DemoMessage.WaitingForStep({ nextLabel: event.nextLabel }))
                break
            }
          }
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              Queue.offerUnsafe(
                queue,
                DemoMessage.RunCompleted({
                  ok: result.ok,
                  errorTitle: result.errorTitle,
                  errorDetail: result.errorDetail
                })
              )
              Queue.endUnsafe(queue)
            })
          )
        )
      )

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ctrl.pendingStep = null
        })
      )
    })
  )

const createThemeSyncStream = (iframeId: string): Stream.Stream<DemoMsg> =>
  Stream.callback<DemoMsg>(() =>
    Effect.gen(function*() {
      if (typeof document === "undefined") return
      const sync = () => {
        const el = document.getElementById(iframeId)
        if (el instanceof HTMLIFrameElement) {
          syncIframeTheme(el)
        }
      }
      sync()
      const timer = window.setTimeout(sync, 120)
      const observer = new MutationObserver(sync)
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          window.clearTimeout(timer)
          observer.disconnect()
        })
      )
    })
  )

const shortUrlPath = (url: string): string => {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return url
  }
}

const pct = (value: number, total: number): string => `${((value / total) * 100).toFixed(3)}%`

export const InteractiveDemo = Html.component({
  name: "InteractiveDemo",
  props: Schema.Struct({
    instanceId: Schema.String,
    variant: Schema.Literals(["embedded", "full"])
  }),
  model: Schema.Struct({
    scenarioId: ScenarioIdSchema,
    code: Schema.String,
    runId: Schema.Number,
    running: Schema.Boolean,
    runMode: RunModeSchema,
    speed: SpeedSchema,
    waitingLabel: Schema.NullOr(Schema.String),
    inspectorTab: InspectorTabSchema,
    steps: Schema.Array(StepEntrySchema),
    bidiFrames: Schema.Array(BidiEntrySchema),
    network: Schema.Array(NetworkEntrySchema),
    consoleLogs: Schema.Array(Schema.String),
    highlight: Schema.NullOr(HighlightSchema),
    screenshotUrl: Schema.NullOr(Schema.String),
    status: Schema.Literals(["idle", "booting", "running", "paused", "passed", "failed"]),
    errorTitle: Schema.NullOr(Schema.String),
    errorDetail: Schema.NullOr(Schema.String)
  }),
  message: DemoMessage
}).make({
  init: () => {
    const initial = DEMO_SCENARIOS[0]!
    return {
      scenarioId: initial.id,
      code: initial.code,
      runId: 0,
      running: false,
      runMode: "run" as const,
      speed: "normal" as const,
      waitingLabel: null,
      inspectorTab: "steps" as const,
      steps: [],
      bidiFrames: [],
      network: [],
      consoleLogs: [],
      highlight: null,
      screenshotUrl: null,
      status: "idle" as const,
      errorTitle: null,
      errorDetail: null
    }
  },
  update: {
    SelectedScenario: ($, { id }) => {
      const scenario = getScenarioById(id)
      return $.evolve({
        scenarioId: id,
        code: scenario.code,
        running: false,
        waitingLabel: null,
        steps: [],
        bidiFrames: [],
        network: [],
        consoleLogs: [],
        highlight: null,
        screenshotUrl: null,
        status: "idle",
        errorTitle: null,
        errorDetail: null,
        inspectorTab: id === "bidi" ? "bidi" : "steps"
      })
    },
    EditedCode: ($, { code }) => $.evolve({ code }),
    ClickedRun: ($) => {
      if ($.model.running && $.model.status === "paused") {
        return $.evolve({
          runMode: "run",
          status: "running",
          waitingLabel: null
        }).run(
          AdvanceStepCommand.make({
            instanceId: $.props.instanceId,
            continueAll: true
          }).pipe(Command.asNoop)
        )
      }
      return $.evolve({
        runId: $.model.runId + 1,
        running: true,
        runMode: "run",
        waitingLabel: null,
        steps: [],
        bidiFrames: [],
        network: [],
        consoleLogs: [],
        highlight: null,
        status: "running",
        errorTitle: null,
        errorDetail: null
      })
    },
    ClickedStep: ($) => {
      if ($.model.running && $.model.status === "paused") {
        return $.evolve({
          status: "running",
          waitingLabel: null
        }).run(
          AdvanceStepCommand.make({
            instanceId: $.props.instanceId,
            continueAll: false
          }).pipe(Command.asNoop)
        )
      }
      if ($.model.running) return $.model
      return $.evolve({
        runId: $.model.runId + 1,
        running: true,
        runMode: "step",
        waitingLabel: null,
        steps: [],
        bidiFrames: [],
        network: [],
        consoleLogs: [],
        highlight: null,
        status: "running",
        errorTitle: null,
        errorDetail: null
      })
    },
    ClickedStop: ($) =>
      $.evolve({
        running: false,
        waitingLabel: null,
        highlight: null,
        status: "idle"
      }),
    ClickedReset: ($) => {
      const scenario = getScenarioById($.model.scenarioId)
      return $.evolve({
        code: scenario.code,
        running: false,
        waitingLabel: null,
        steps: [],
        bidiFrames: [],
        network: [],
        consoleLogs: [],
        highlight: null,
        screenshotUrl: null,
        status: "idle",
        errorTitle: null,
        errorDetail: null
      })
    },
    ResetCodeOnly: ($) => {
      const scenario = getScenarioById($.model.scenarioId)
      return $.evolve({ code: scenario.code })
    },
    ToggledSpeed: ($) => {
      const next = $.model.speed === "normal" ? "fast" : "normal"
      return $.evolve({ speed: next }).run(
        UpdateSpeedCommand.make({ instanceId: $.props.instanceId, speed: next }).pipe(Command.asNoop)
      )
    },
    SelectedInspectorTab: ($, { tab }) => $.evolve({ inspectorTab: tab }),
    EngineBooting: ($) => $.evolve({ status: "booting" }),
    EngineReady: ($) => $.evolve({ status: $.model.running ? "running" : $.model.status }),
    StepStarted: ($, { entry }) =>
      $.evolve({
        status: "running",
        waitingLabel: null,
        steps: [...$.model.steps, entry]
      }),
    StepFinished: ($, { detail, durationMs, id, status }) =>
      $.evolve({
        steps: $.model.steps.map((item) =>
          item.id === id
            ? { ...item, status, durationMs, detail: detail ?? item.detail }
            : item
        )
      }),
    HighlightChanged: ($, { highlight }) => $.evolve({ highlight }),
    ScreenshotCaptured: ($, { dataUrl }) => $.evolve({ screenshotUrl: dataUrl }),
    NetworkUpdated: ($, { entry }) => {
      const exists = $.model.network.some((n) => n.id === entry.id)
      const nextNetwork = exists
        ? $.model.network.map((n) => (n.id === entry.id ? entry : n))
        : [...$.model.network, entry]
      return $.evolve({ network: nextNetwork })
    },
    BidiFrameReceived: ($, { entry }) =>
      $.evolve({
        bidiFrames: [...$.model.bidiFrames.slice(-119), entry]
      }),
    ConsoleLogged: ($, { text }) => $.evolve({ consoleLogs: [...$.model.consoleLogs, text] }),
    WaitingForStep: ($, { nextLabel }) =>
      $.evolve({
        status: "paused",
        waitingLabel: nextLabel
      }),
    RunCompleted: ($, { errorDetail, errorTitle, ok }) =>
      $.evolve({
        running: false,
        waitingLabel: null,
        status: ok ? "passed" : "failed",
        errorTitle,
        errorDetail,
        inspectorTab: !ok ? "output" : $.model.inspectorTab
      })
  },
  subscriptions: ({ model, props }) => {
    const iframeId = `${props.instanceId}-iframe`
    const scenario = getScenarioById(model.scenarioId)
    const app = SANDBOX_APPS[scenario.appId]
    const subs = [
      Subscription.make(
        "demo-theme",
        [props.instanceId, scenario.appId, model.screenshotUrl === null ? "preview" : "wasm"],
        () => createThemeSyncStream(iframeId)
      )
    ]
    if (model.running && model.runId > 0) {
      subs.push(
        Subscription.make(
          "demo-run",
          [props.instanceId, model.runId],
          () =>
            createRunStream({
              instanceId: props.instanceId,
              appUrl: app.url,
              code: model.code,
              initialMode: model.runMode,
              initialSpeed: model.speed
            })
        )
      )
    }
    return subs
  },
  view: (h, model) => {
    const scenario = getScenarioById(model.scenarioId)
    const app = SANDBOX_APPS[scenario.appId]
    const iframeId = `${h.props.instanceId}-iframe`
    const isModified = model.code !== scenario.code
    const isEmbedded = h.props.variant === "embedded"
    const lineCount = Math.max(1, model.code.split("\n").length)

    const statusBadge = () => {
      switch (model.status) {
        case "idle":
          return h.span.class("demo-status-pill is-idle").children("Ready")
        case "booting":
          return h.span.class("demo-status-pill is-running").children("Booting WASM…")
        case "running":
          return h.span.class("demo-status-pill is-running").children("Running…")
        case "paused":
          return h.span.class("demo-status-pill is-paused").children("Paused")
        case "passed":
          return h.span.class("demo-status-pill is-passed").children(CheckIcon(h, 12), "Passed")
        case "failed":
          return h.span.class("demo-status-pill is-failed").children("Failed")
      }
    }

    return h.section
      .class(isEmbedded ? "demo-card is-embedded" : "demo-card is-full")
      .attr("aria-label", "Interactive Kurogo playground")
      .children(
        h.div.class("demo-topbar").children(
          h.div.class("demo-tabs").attrs({ role: "tablist", "aria-label": "Demo scenarios" }).children(
            DEMO_SCENARIOS.map((item) => {
              const active = item.id === model.scenarioId
              return h.button
                .class(active ? "demo-tab is-active" : "demo-tab")
                .attrs({
                  type: "button",
                  role: "tab",
                  "aria-selected": `${active}`
                })
                .on("click", DemoMessage.SelectedScenario({ id: item.id }))
                .children(isEmbedded ? item.shortLabel : item.label)
            })
          ),
          h.div.class("demo-topbar-actions").children(
            statusBadge(),
            isEmbedded
              ? h.a
                .class("demo-expand-link")
                .attr("href", playgroundHref())
                .children("Full playground", ArrowUpRightIcon(h, 12))
              : undefined
          )
        ),
        h.div.class("demo-controls").children(
          h.div.class("demo-scenario-meta").children(
            h.p.class("demo-scenario-desc").children(scenario.description),
            h.span.class("demo-scenario-badge").children(scenario.badge)
          ),
          h.div.class("demo-btn-group").children(
            h.button
              .class("demo-btn demo-btn-primary")
              .attrs({
                type: "button",
                title: "Run program in TinyBrowser WASM (⌘/Ctrl + Enter)"
              })
              .on("click", DemoMessage.ClickedRun())
              .children(
                PlayIcon(h, 11),
                model.running && model.status === "paused" ? "Continue" : "Run"
              ),
            h.button
              .class("demo-btn")
              .attrs({
                type: "button",
                ...(model.running && model.status !== "paused" ? { disabled: "" } : {}),
                title: "Execute one Kurogo step at a time"
              })
              .on("click", DemoMessage.ClickedStep())
              .children(
                StepIcon(h, 13),
                model.running && model.status === "paused" ? "Next step" : "Step"
              ),
            model.running
              ? h.button
                .class("demo-btn demo-btn-danger")
                .attrs({ type: "button", title: "Stop execution" })
                .on("click", DemoMessage.ClickedStop())
                .children(StopIcon(h, 11), "Stop")
              : undefined,
            h.button
              .class(model.speed === "fast" ? "demo-btn is-toggled" : "demo-btn")
              .attrs({
                type: "button",
                "aria-pressed": `${model.speed === "fast"}`,
                title: "Toggle playback pacing"
              })
              .on("click", DemoMessage.ToggledSpeed())
              .children(BoltIcon(h, 12), model.speed === "fast" ? "Fast" : "1×"),
            h.button
              .class("demo-btn demo-btn-icon")
              .attrs({ type: "button", title: "Reset code and preview", "aria-label": "Reset demo" })
              .on("click", DemoMessage.ClickedReset())
              .children(ResetIcon(h, 13))
          )
        ),
        h.div.class("demo-split").children(
          // Left: Editable code pane
          h.div.class("demo-pane demo-code-pane").children(
            h.div.class("demo-pane-header").children(
              h.div.class("demo-pane-title-group").children(
                h.span.class("demo-pane-title").children("program.ts"),
                isModified
                  ? h.span.class("demo-modified-dot").children("edited")
                  : undefined
              ),
              h.div.class("demo-pane-actions").children(
                isModified
                  ? h.button
                    .class("demo-mini-btn")
                    .attrs({ type: "button" })
                    .on("click", DemoMessage.ResetCodeOnly())
                    .children("Restore")
                  : undefined,
                h.span.class("demo-hint-kbd").children("⌘↵ run"),
                CopyButton(h, {
                  key: `${h.props.instanceId}-copy-${model.scenarioId}`,
                  props: { text: model.code, label: "Copy demo code" }
                })
              )
            ),
            h.div.class("demo-code-scroll").children(
              h.div.class("demo-editor-grid").children(
                h.div.class("demo-gutter").attr("aria-hidden", "true").children(
                  Array.from({ length: lineCount }, (_, idx) => h.span.class("demo-line-num").children(String(idx + 1)))
                ),
                h.div.class("demo-editor-stack").children(
                  h.pre.class("demo-code-highlight").attr("aria-hidden", "true").children(
                    h.code.children(renderHighlightedEditorCode(h, model.code))
                  ),
                  h.textarea
                    .class("demo-code-textarea")
                    .attrs({
                      "aria-label": "Editable Kurogo demo program",
                      spellcheck: "false",
                      autocomplete: "off",
                      autocapitalize: "off",
                      wrap: "off"
                    })
                    .value(model.code)
                    .on("input", ({ value }) => DemoMessage.EditedCode({ code: value }))
                    .on(
                      "keydown",
                      ({ ctrl, key, meta }) => {
                        if (key === "Enter" && (meta || ctrl)) {
                          return DemoMessage.ClickedRun()
                        }
                        return undefined
                      },
                      { preventDefault: true }
                    )
                )
              )
            ),
            model.waitingLabel
              ? h.div.class("demo-step-banner").children(
                h.span.class("demo-step-banner-tag").children("NEXT"),
                h.code.class("demo-step-banner-code").children(model.waitingLabel)
              )
              : undefined
          ),
          // Right: Live TinyBrowser WASM viewport + Steps / BiDi / Network / Output inspector
          h.div.class("demo-pane demo-preview-pane").children(
            h.div.class("demo-browser-chrome").children(
              h.div.class("demo-browser-dots").attr("aria-hidden", "true").children(
                h.span.class("demo-dot"),
                h.span.class("demo-dot"),
                h.span.class("demo-dot")
              ),
              h.div.class("demo-url-bar").children(
                h.span.class("demo-url-scheme").children("https://"),
                h.span.class("demo-url-host").children("demo.kurogo.dev"),
                h.span.class("demo-url-path").children(shortUrlPath(app.url))
              ),
              h.span
                .class(model.screenshotUrl ? "demo-live-tag is-wasm" : "demo-live-tag")
                .children(model.screenshotUrl ? "TinyBrowser WASM" : "BiDi WASM")
            ),
            h.div.class("demo-viewport-wrap").children(
              model.screenshotUrl
                ? h.div.class("demo-wasm-stage").children(
                  h.img
                    .class("demo-wasm-frame")
                    .attrs({
                      src: model.screenshotUrl,
                      alt: `${app.title} rendered by TinyBrowser WASM`
                    }),
                  model.highlight
                    ? h.div.class("demo-overlay").attr("aria-hidden", "true").children(
                      ...model.highlight.rects.map((rect, idx) =>
                        h.div
                          .class(`demo-hl-box is-${model.highlight!.kind}`)
                          .style({
                            left: pct(rect.x, DEMO_VIEWPORT.width),
                            top: pct(rect.y, DEMO_VIEWPORT.height),
                            width: pct(rect.width, DEMO_VIEWPORT.width),
                            height: pct(rect.height, DEMO_VIEWPORT.height)
                          })
                          .children(
                            idx === 0
                              ? h.span
                                .class(`demo-hl-label is-${model.highlight!.kind}`)
                                .children(model.highlight!.label)
                              : undefined
                          )
                      ),
                      model.highlight.clickPoint
                        ? h.div
                          .class("demo-click-pulse")
                          .style({
                            left: pct(model.highlight.clickPoint.x, DEMO_VIEWPORT.width),
                            top: pct(model.highlight.clickPoint.y, DEMO_VIEWPORT.height)
                          })
                        : undefined
                    )
                    : undefined
                )
                : h.iframe
                  .id(iframeId)
                  .class("demo-iframe")
                  .attrs({
                    title: `${app.title} initial preview`,
                    srcdoc: app.html
                  }),
              model.status === "booting"
                ? h.div.class("demo-boot-overlay").children(
                  h.span.class("demo-boot-pill").children("Loading TinyBrowser WASM engine…")
                )
                : undefined
            ),
            h.div.class("demo-inspector").children(
              h.div.class("demo-inspector-tabs").attr("role", "tablist").children(
                h.button
                  .class(model.inspectorTab === "steps" ? "demo-inspector-tab is-active" : "demo-inspector-tab")
                  .attrs({ type: "button", role: "tab", "aria-selected": `${model.inspectorTab === "steps"}` })
                  .on("click", DemoMessage.SelectedInspectorTab({ tab: "steps" }))
                  .children(
                    "Steps",
                    model.steps.length > 0
                      ? h.span.class("demo-count-badge").children(String(model.steps.length))
                      : undefined
                  ),
                h.button
                  .class(model.inspectorTab === "bidi" ? "demo-inspector-tab is-active" : "demo-inspector-tab")
                  .attrs({ type: "button", role: "tab", "aria-selected": `${model.inspectorTab === "bidi"}` })
                  .on("click", DemoMessage.SelectedInspectorTab({ tab: "bidi" }))
                  .children(
                    "BiDi",
                    model.bidiFrames.length > 0
                      ? h.span.class("demo-count-badge").children(String(model.bidiFrames.length))
                      : undefined
                  ),
                h.button
                  .class(model.inspectorTab === "network" ? "demo-inspector-tab is-active" : "demo-inspector-tab")
                  .attrs({ type: "button", role: "tab", "aria-selected": `${model.inspectorTab === "network"}` })
                  .on("click", DemoMessage.SelectedInspectorTab({ tab: "network" }))
                  .children(
                    "Network",
                    model.network.length > 0
                      ? h.span.class("demo-count-badge").children(String(model.network.length))
                      : undefined
                  ),
                h.button
                  .class(model.inspectorTab === "output" ? "demo-inspector-tab is-active" : "demo-inspector-tab")
                  .attrs({ type: "button", role: "tab", "aria-selected": `${model.inspectorTab === "output"}` })
                  .on("click", DemoMessage.SelectedInspectorTab({ tab: "output" }))
                  .children(
                    "Output",
                    model.consoleLogs.length > 0 || model.errorTitle
                      ? h.span
                        .class(model.errorTitle ? "demo-count-badge is-error" : "demo-count-badge")
                        .children(model.errorTitle ? "!" : String(model.consoleLogs.length))
                      : undefined
                  )
              ),
              h.div.class("demo-inspector-body").children(
                model.inspectorTab === "steps"
                  ? model.steps.length === 0
                    ? h.div.class("demo-empty").children(
                      "Click Run or Step to drive TinyBrowser WASM over WebDriver BiDi."
                    )
                    : h.ol.class("demo-step-list").children(
                      model.steps.map((step) =>
                        h.li.class(`demo-step-item is-${step.status}`).children(
                          h.span.class(`demo-step-dot is-${step.status}`),
                          h.div.class("demo-step-main").children(
                            h.code.class("demo-step-label").children(step.label),
                            step.detail ? h.div.class("demo-step-detail").children(step.detail) : undefined
                          ),
                          step.durationMs !== null
                            ? h.span.class("demo-step-ms").children(`${step.durationMs}ms`)
                            : h.span.class("demo-step-ms").children("…")
                        )
                      )
                    )
                  : model.inspectorTab === "bidi"
                  ? model.bidiFrames.length === 0
                    ? h.div.class("demo-empty").children(
                      "Raw W3C WebDriver BiDi JSON-RPC frames exchanged with TinyBrowser WASM appear here."
                    )
                    : h.ol.class("demo-bidi-list").children(
                      model.bidiFrames.map((frame) =>
                        h.li.class(frame.isError ? "demo-bidi-item is-error" : "demo-bidi-item").children(
                          h.div.class("demo-bidi-top").children(
                            h.span.class(`demo-bidi-dir is-${frame.direction}`).children(
                              frame.direction === "out" ? "→" : frame.direction === "in" ? "←" : "⚡"
                            ),
                            h.code.class("demo-bidi-method").children(frame.method),
                            frame.rpcId !== null
                              ? h.span.class("demo-step-ms").children(`#${frame.rpcId}`)
                              : undefined
                          ),
                          frame.preview
                            ? h.code.class("demo-net-preview").children(frame.preview)
                            : undefined
                        )
                      )
                    )
                  : model.inspectorTab === "network"
                  ? model.network.length === 0
                    ? h.div.class("demo-empty").children(
                      "No fetch requests yet. Try the Intercept or Play Gate scenario."
                    )
                    : h.ul.class("demo-net-list").children(
                      model.network.map((req) =>
                        h.li.class("demo-net-item").children(
                          h.div.class("demo-net-top").children(
                            h.span.class("demo-net-method").children(req.method),
                            h.code.class("demo-net-url").children(shortUrlPath(req.url)),
                            h.span.class(`demo-net-pill is-${req.state}`).children(
                              req.state === "held"
                                ? "HELD"
                                : req.state === "blocked"
                                ? "BLOCKED"
                                : req.state === "mocked"
                                ? `MOCK ${req.statusCode ?? 200}`
                                : `${req.statusCode ?? 200}`
                            )
                          ),
                          req.responsePreview
                            ? h.code.class("demo-net-preview").children(req.responsePreview)
                            : undefined
                        )
                      )
                    )
                  : h.div.class("demo-output-wrap").children(
                    model.errorTitle
                      ? h.div.class("demo-error-box").children(
                        h.div.class("demo-error-title").children(model.errorTitle),
                        model.errorDetail ? h.pre.class("demo-error-detail").children(model.errorDetail) : undefined
                      )
                      : undefined,
                    model.consoleLogs.length === 0 && !model.errorTitle
                      ? h.div.class("demo-empty").children(
                        "Console.log() and Schema-decoded Page.evaluate() outputs appear here."
                      )
                      : h.div.class("demo-console-list").children(
                        model.consoleLogs.map((entry) => h.pre.class("demo-console-entry").children(entry))
                      )
                  )
              )
            )
          )
        )
      )
  }
}).pipe(
  Component.provide(AdvanceStepCommand.layer),
  Component.provide(UpdateSpeedCommand.layer)
)
