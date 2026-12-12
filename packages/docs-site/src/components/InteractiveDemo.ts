import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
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
import { CopyButton } from "./CodeBlock.ts"
import { CheckIcon, ChevronDownIcon, PlayIcon, ResetIcon, StepIcon, StopIcon } from "./Icons.ts"

const ScenarioIdSchema = Schema.Literals(["locators", "intercept", "play", "strict-mode", "bidi"])
const decodeScenarioId = Schema.decodeUnknownOption(ScenarioIdSchema)
const InspectorTabSchema = Schema.Literals(["steps", "bidi", "network", "output"])
const RunModeSchema = Schema.Literals(["run", "step"])
const LineStateSchema = Schema.Literals(["next", "running", "failed"])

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
  durationMs: Schema.NullOr(Schema.Number),
  line: Schema.NullOr(Schema.Number)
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
  WaitingForStep: { line: Schema.NullOr(Schema.Number) },
  RunCompleted: {
    ok: Schema.Boolean,
    errorTitle: Schema.NullOr(Schema.String),
    errorDetail: Schema.NullOr(Schema.String)
  }
})

type DemoMsg = typeof DemoMessage.Type

interface LiveController {
  mode: "run" | "step"
  pendingStep: Deferred.Deferred<void> | null
}

const controllers = new Map<string, LiveController>()

const getController = (instanceId: string): LiveController => {
  let ctrl = controllers.get(instanceId)
  if (!ctrl) {
    ctrl = { mode: "run", pendingStep: null }
    controllers.set(instanceId, ctrl)
  }
  return ctrl
}

const EDITOR_PADDING_TOP = 12
const EDITOR_LINE_HEIGHT = 20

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

const createRunStream = (params: {
  readonly instanceId: string
  readonly appUrl: string
  readonly code: string
  readonly initialMode: "run" | "step"
}): Stream.Stream<DemoMsg> =>
  Stream.callback<DemoMsg>((queue) =>
    Effect.gen(function*() {
      const ctrl = getController(params.instanceId)
      ctrl.mode = params.initialMode
      ctrl.pendingStep = null

      const waitForStepGate = (_label: string, line: number | null): Effect.Effect<void> =>
        Effect.gen(function*() {
          if (ctrl.mode === "step") {
            const gate = yield* Deferred.make<void>()
            ctrl.pendingStep = gate
            Queue.offerUnsafe(queue, DemoMessage.WaitingForStep({ line }))
            yield* Deferred.await(gate)
          } else {
            yield* Effect.sleep(Duration.millis(140))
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
                Queue.offerUnsafe(queue, DemoMessage.WaitingForStep({ line: event.line }))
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

const createScrollLineStream = (scrollId: string, line: number): Stream.Stream<DemoMsg> =>
  Stream.callback<DemoMsg>((queue) =>
    Effect.sync(() => {
      if (typeof document !== "undefined") {
        const container = document.getElementById(scrollId)
        if (container) {
          const lineTop = EDITOR_PADDING_TOP + (line - 1) * EDITOR_LINE_HEIGHT
          const lineBottom = lineTop + EDITOR_LINE_HEIGHT
          const pad = 44
          if (lineTop < container.scrollTop + pad) {
            container.scrollTop = Math.max(0, lineTop - pad)
          } else if (lineBottom > container.scrollTop + container.clientHeight - pad) {
            container.scrollTop = lineBottom - container.clientHeight + pad
          }
        }
      }
      Queue.endUnsafe(queue)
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
    activeLine: Schema.NullOr(Schema.Number),
    activeLineState: Schema.NullOr(LineStateSchema),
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
      activeLine: null,
      activeLineState: null,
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
        activeLine: null,
        activeLineState: null,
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
    EditedCode: ($, { code }) =>
      $.evolve({
        code,
        activeLine: $.model.running ? $.model.activeLine : null,
        activeLineState: $.model.running ? $.model.activeLineState : null
      }),
    ClickedRun: ($) => {
      if ($.model.running && $.model.status === "paused") {
        return $.evolve({
          runMode: "run",
          status: "running",
          activeLineState: $.model.activeLine !== null ? "running" : null
        }).run(
          AdvanceStepCommand.make({
            instanceId: $.props.instanceId,
            continueAll: true
          }).pipe(Command.asNoop)
        )
      }
      if ($.model.running) return $.model
      return $.evolve({
        runId: $.model.runId + 1,
        running: true,
        runMode: "run",
        activeLine: null,
        activeLineState: null,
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
          activeLineState: $.model.activeLine !== null ? "running" : null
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
        activeLine: null,
        activeLineState: null,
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
        activeLine: null,
        activeLineState: null,
        highlight: null,
        status: "idle"
      }),
    ClickedReset: ($) => {
      const scenario = getScenarioById($.model.scenarioId)
      return $.evolve({
        code: scenario.code,
        running: false,
        activeLine: null,
        activeLineState: null,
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
      return $.evolve({
        code: scenario.code,
        activeLine: $.model.running ? $.model.activeLine : null,
        activeLineState: $.model.running ? $.model.activeLineState : null
      })
    },
    SelectedInspectorTab: ($, { tab }) => $.evolve({ inspectorTab: tab }),
    EngineBooting: ($) => $.evolve({ status: "booting" }),
    EngineReady: ($) => $.evolve({ status: $.model.running ? "running" : $.model.status }),
    StepStarted: ($, { entry }) =>
      $.evolve({
        status: "running",
        activeLine: entry.line,
        activeLineState: entry.line !== null ? "running" : null,
        steps: [...$.model.steps, entry]
      }),
    StepFinished: ($, { detail, durationMs, id, status }) =>
      $.evolve({
        activeLineState: status === "failed" && $.model.activeLine !== null ? "failed" : $.model.activeLineState,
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
    WaitingForStep: ($, { line }) =>
      $.evolve({
        status: "paused",
        activeLine: line,
        activeLineState: line !== null ? "next" : null
      }),
    RunCompleted: ($, { errorDetail, errorTitle, ok }) =>
      $.evolve({
        running: false,
        activeLine: ok ? null : $.model.activeLine,
        activeLineState: ok ? null : $.model.activeLine !== null ? "failed" : null,
        status: ok ? "passed" : "failed",
        errorTitle,
        errorDetail,
        inspectorTab: !ok ? "output" : $.model.inspectorTab
      })
  },
  subscriptions: ({ model, props }) => {
    const iframeId = `${props.instanceId}-iframe`
    const scrollId = `${props.instanceId}-code-scroll`
    const scenario = getScenarioById(model.scenarioId)
    const app = SANDBOX_APPS[scenario.appId]
    const subs = [
      Subscription.make(
        "demo-theme",
        [props.instanceId, scenario.appId, model.screenshotUrl === null ? "preview" : "wasm"],
        () => createThemeSyncStream(iframeId)
      )
    ]
    if (model.activeLine !== null) {
      const targetLine = model.activeLine
      subs.push(
        Subscription.make(
          "demo-scroll-line",
          [props.instanceId, targetLine],
          () => createScrollLineStream(scrollId, targetLine)
        )
      )
    }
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
              initialMode: model.runMode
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
    const scrollId = `${h.props.instanceId}-code-scroll`
    const isModified = model.code !== scenario.code
    const isEmbedded = h.props.variant === "embedded"
    const isStepping = model.running && model.runMode === "step"
    const canReset = !model.running &&
      (isModified || model.status !== "idle" || model.screenshotUrl !== null || model.steps.length > 0)
    const lineCount = Math.max(1, model.code.split("\n").length)
    const activeLine = model.activeLine
    const activeLineState = model.activeLineState

    const statusBadge = () => {
      switch (model.status) {
        case "idle":
          return undefined
        case "booting":
          return h.span.class("demo-status-pill is-running").children("Loading…")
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

    const actionButtons = () =>
      model.running
        ? isStepping
          ? [
            h.button
              .class("demo-btn demo-btn-danger")
              .attrs({ type: "button", title: "Stop execution" })
              .on("click", DemoMessage.ClickedStop())
              .children(StopIcon(h, 11), "Stop"),
            h.button
              .class("demo-btn")
              .attrs({
                type: "button",
                ...(model.status !== "paused" ? { disabled: "" } : {}),
                title: "Continue running remaining steps"
              })
              .on("click", DemoMessage.ClickedRun())
              .children(PlayIcon(h, 11), "Continue"),
            h.button
              .class("demo-btn demo-btn-primary")
              .attrs({
                type: "button",
                ...(model.status !== "paused" ? { disabled: "" } : {}),
                title: "Run next step"
              })
              .on("click", DemoMessage.ClickedStep())
              .children(StepIcon(h, 13), "Step")
          ]
          : [
            h.button
              .class("demo-btn demo-btn-danger")
              .attrs({ type: "button", title: "Stop execution" })
              .on("click", DemoMessage.ClickedStop())
              .children(StopIcon(h, 11), "Stop")
          ]
        : [
          canReset
            ? h.button
              .class("demo-btn demo-btn-ghost demo-btn-icon")
              .attrs({ type: "button", title: "Reset code and preview", "aria-label": "Reset demo" })
              .on("click", DemoMessage.ClickedReset())
              .children(ResetIcon(h, 13))
            : undefined,
          h.button
            .class("demo-btn demo-btn-primary")
            .attrs({
              type: "button",
              title: "Run program (⌘/Ctrl + Enter)"
            })
            .on("click", DemoMessage.ClickedRun())
            .children(PlayIcon(h, 11), "Run"),
          h.button
            .class("demo-btn")
            .attrs({
              type: "button",
              title: "Step through one line at a time"
            })
            .on("click", DemoMessage.ClickedStep())
            .children(StepIcon(h, 13), "Step")
        ]

    return h.section
      .class(isEmbedded ? "demo-card is-embedded" : "demo-card is-full")
      .attr("aria-label", "Interactive Kurogo playground")
      .children(
        ...(isEmbedded
          ? [
            h.div.class("demo-embedded-bar").children(
              h.div.class("demo-embedded-left").children(
                h.div.class("demo-select-wrap").children(
                  h.select
                    .class("demo-select")
                    .attrs({ "aria-label": "Example" })
                    .value(model.scenarioId)
                    .on("change", ({ value }) => {
                      const parsed = decodeScenarioId(value)
                      return Option.isSome(parsed) ? DemoMessage.SelectedScenario({ id: parsed.value }) : undefined
                    })
                    .children(
                      DEMO_SCENARIOS.map((item) =>
                        h.option
                          .attrs({
                            value: item.id,
                            ...(item.id === model.scenarioId ? { selected: "" } : {})
                          })
                          .children(item.label)
                      )
                    ),
                  h.span.class("demo-select-chevron").attr("aria-hidden", "true").children(ChevronDownIcon(h, 13))
                ),
                statusBadge()
              ),
              h.div.class("demo-btn-group").children(...actionButtons())
            )
          ]
          : [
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
                    .children(item.label)
                })
              ),
              h.div.class("demo-topbar-actions").children(statusBadge())
            ),
            h.div.class("demo-controls").children(
              h.p.class("demo-scenario-desc").children(scenario.description),
              h.div.class("demo-btn-group").children(...actionButtons())
            )
          ]),
        h.div.class("demo-split").children(
          // Left: Editable code pane
          h.div.class("demo-pane demo-code-pane").children(
            isEmbedded
              ? undefined
              : h.div.class("demo-pane-header").children(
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
                  CopyButton(h, {
                    key: `${h.props.instanceId}-copy-${model.scenarioId}`,
                    props: { text: model.code, label: "Copy demo code" }
                  })
                )
              ),
            h.div.id(scrollId).class("demo-code-scroll").children(
              h.div.class("demo-editor-grid").children(
                activeLine !== null && activeLineState !== null
                  ? h.div
                    .class(`demo-line-highlight is-${activeLineState}`)
                    .attr("aria-hidden", "true")
                    .style({ top: `${EDITOR_PADDING_TOP + (activeLine - 1) * EDITOR_LINE_HEIGHT}px` })
                  : undefined,
                h.div.class("demo-gutter").attr("aria-hidden", "true").children(
                  Array.from({ length: lineCount }, (_, idx) => {
                    const lineNum = idx + 1
                    const isActive = activeLine === lineNum && activeLineState !== null
                    return h.span
                      .class(isActive ? `demo-line-num is-${activeLineState}` : "demo-line-num")
                      .children(String(lineNum))
                  })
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
            )
          ),
          // Right: Live browser viewport (+ Inspector in full mode)
          h.div.class("demo-pane demo-preview-pane").children(
            isEmbedded
              ? undefined
              : h.div.class("demo-browser-chrome").children(
                h.div.class("demo-browser-dots").attr("aria-hidden", "true").children(
                  h.span.class("demo-dot"),
                  h.span.class("demo-dot"),
                  h.span.class("demo-dot")
                ),
                h.div.class("demo-url-bar").children(
                  h.span.class("demo-url-scheme").children("https://"),
                  h.span.class("demo-url-host").children("demo.kurogo.dev"),
                  h.span.class("demo-url-path").children(shortUrlPath(app.url))
                )
              ),
            h.div.class("demo-viewport-wrap").children(
              model.screenshotUrl
                ? h.div.class("demo-wasm-stage").children(
                  h.img
                    .class("demo-wasm-frame")
                    .attrs({
                      src: model.screenshotUrl,
                      alt: `${app.title} live preview`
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
                  h.span.class("demo-boot-pill").children("Loading browser…")
                )
                : undefined
            ),
            isEmbedded
              ? model.errorTitle
                ? h.div.class("demo-embedded-error").children(
                  h.span.class("demo-error-title").children(model.errorTitle),
                  model.errorDetail ? h.span.class("demo-embedded-error-detail").children(model.errorDetail) : undefined
                )
                : undefined
              : h.div.class("demo-inspector").children(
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
                      ? h.div.class("demo-empty").children("No steps yet.")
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
                      ? h.div.class("demo-empty").children("No BiDi frames yet.")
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
                      ? h.div.class("demo-empty").children("No requests yet.")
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
                        ? h.div.class("demo-empty").children("No output yet.")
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
  Component.provide(AdvanceStepCommand.layer)
)
