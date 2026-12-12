import type { TinyBrowser as WasmTinyBrowser } from "@tinybrowser/wasm"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as BidiBrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as BidiEmulation from "kurogo/bidi-protocol/Emulation"
import * as BidiInput from "kurogo/bidi-protocol/Input"
import * as BidiNetwork from "kurogo/bidi-protocol/Network"
import * as BidiScript from "kurogo/bidi-protocol/Script"
import * as BidiSession from "kurogo/bidi-protocol/Session"
import * as BidiStorage from "kurogo/bidi-protocol/Storage"
import * as Browser from "kurogo/Browser"
import * as BrowserContext from "kurogo/BrowserContext"
import * as BrowserError from "kurogo/BrowserError"
import * as Dialog from "kurogo/Dialog"
import * as Frame from "kurogo/Frame"
import * as Intercept from "kurogo/Intercept"
import * as Locator from "kurogo/Locator"
import * as Page from "kurogo/Page"
import * as Dialogs from "kurogo/testing/Dialogs"
import * as Expect from "kurogo/testing/Expect"
import * as Network from "kurogo/testing/Network"
import * as Play from "kurogo/testing/Play"
import * as TinyBrowser from "kurogo/TinyBrowser"
import {
  createBrowserTinyBrowserInstance,
  DEMO_VIEWPORT,
  type DemoEvent,
  makeTinyBrowserWasmLayer,
  type StepLogEntry,
  uint8ArrayToPngDataUrl
} from "./tinyBrowserRuntime.ts"

const BidiProtocol = {
  Session: BidiSession,
  BrowsingContext: BidiBrowsingContext,
  Script: BidiScript,
  Network: BidiNetwork,
  Storage: BidiStorage,
  Emulation: BidiEmulation,
  Input: BidiInput
} as const

export const formatValue = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof RegExp) return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const PLAYGROUND_SOURCE_URL = "kurogo-playground.ts"

const extractPlaygroundLine = (stack: string | undefined): number | null => {
  if (!stack) return null
  const match = /kurogo-playground\.ts:(\d+):\d+/.exec(stack)
  return match ? Number(match[1]) : null
}

export const preparePlaygroundSource = (source: string): string =>
  source
    .replace(/^[ \t]*import\s+[\s\S]*?from\s+["'][^"']+["'][ \t]*;?[ \t]*$/gm, (match) => match.replace(/[^\n]/g, ""))
    .replace(/^[ \t]*export[ \t]+(?=(?:const|let|var|function)\b)/gm, "")
    .replace(/[ \t]+as[ \t]+const\b/g, "")

export const formatRunError = (error: unknown): { readonly title: string; readonly detail: string } => {
  if (Play.isPlayError(error)) {
    const causeMsg = error.cause instanceof Error ? error.cause.message : String(error.cause)
    return { title: `PlayError at step #${error.stepIndex} (${error.stepLabel})`, detail: causeMsg }
  }
  if (BrowserError.isBrowserError(error)) {
    return { title: `BrowserError (${error.reason._tag})`, detail: error.reason.message }
  }
  if (error instanceof Error) {
    return { title: error.name || "Error", detail: error.message }
  }
  return { title: "Error", detail: String(error) }
}

const formatArg = (value: unknown): string => {
  if (Locator.isLocator(value)) return value.selector
  if (value instanceof RegExp) return String(value)
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>
    if (typeof rec.method === "string") return rec.method
    if (typeof rec.name === "string") return rec.name
  }
  return ""
}

export interface RunPlaygroundOptions {
  readonly code: string
  readonly baseUrl: string
  readonly initialUrl: string
  readonly getTheme?: () => "light" | "dark"
  readonly wasmBrowser?: WasmTinyBrowser
  readonly captureScreenshots?: boolean
  readonly waitForStepGate: (label: string, line: number | null) => Effect.Effect<void>
  readonly onEvent: (event: DemoEvent) => void
}

export interface RunPlaygroundResult {
  readonly ok: boolean
  readonly errorTitle: string | null
  readonly errorDetail: string | null
}

type AnyEffectFn = (...args: ReadonlyArray<any>) => Effect.Effect<any, any, any>

const CLICK_ACTIONS = new Set(["click", "dblclick", "hover", "check", "uncheck"])
const LOCATOR_ACTIONS = ["click", "dblclick", "hover", "fill", "clear", "press", "check", "uncheck", "selectOption"]
const PLAY_ACTIONS = ["click", "fill", "press", "check", "uncheck"]
const EXPECT_METHODS = [
  "text",
  "visible",
  "hidden",
  "count",
  "disabled",
  "enabled",
  "checked",
  "value",
  "title",
  "url",
  "poll"
]

export const runPlaygroundProgram = Effect.fnUntraced(function*(
  options: RunPlaygroundOptions
): Effect.fn.Return<RunPlaygroundResult> {
  const { code, onEvent, waitForStepGate } = options
  const shouldScreenshot = options.captureScreenshots ?? true
  const totalLines = code.split("\n").length
  let lineOffset: number | null = null
  let stepId = 0

  const captureCallerLine = (): number | null => {
    if (lineOffset === null) return null
    const raw = extractPlaygroundLine(new Error().stack)
    if (raw === null) return null
    const line = raw - lineOffset
    return line >= 1 && line <= totalLines ? line : null
  }

  const captureFrame: Effect.Effect<void, never, Page.Page> = shouldScreenshot
    ? Page.screenshot().pipe(
      Effect.tap((png) => Effect.sync(() => onEvent({ _tag: "Screenshot", dataUrl: uint8ArrayToPngDataUrl(png) }))),
      Effect.ignore
    )
    : Effect.void

  const highlightLocator = (locator: Locator.Locator, label: string, kind: "action" | "assert", withClick: boolean) =>
    Locator.boundingBox(locator).pipe(
      Effect.tap((maybeBox) =>
        Effect.sync(() => {
          if (Option.isNone(maybeBox)) return
          const b = maybeBox.value
          onEvent({
            _tag: "Highlight",
            highlight: {
              rects: [{ x: b.x, y: b.y, width: b.width, height: b.height }],
              label,
              kind,
              clickPoint: withClick ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null
            }
          })
        })
      ),
      Effect.ignore
    )

  const trackStep = <A, E, R>(
    kind: StepLogEntry["kind"],
    label: string,
    effect: Effect.Effect<A, E, R>,
    screenshotAfter = false,
    gate = true,
    line: number | null = null
  ): Effect.Effect<A, E, R | Page.Page> =>
    Effect.gen(function*() {
      if (gate) yield* waitForStepGate(label, line)
      const id = ++stepId
      const startedAt = performance.now()
      onEvent({
        _tag: "StepStarted",
        entry: { id, kind, label, detail: null, status: "running", durationMs: null, line }
      })
      const exit = yield* Effect.exit(effect)
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt))
      if (exit._tag === "Success") {
        onEvent({ _tag: "StepFinished", id, status: "passed", durationMs })
        if (screenshotAfter) yield* captureFrame
        return exit.value
      }
      const first = exit.cause.reasons[0]
      const detail = first && first._tag === "Fail" ? formatRunError(first.error).detail : "Interrupted"
      onEvent({ _tag: "StepFinished", id, status: "failed", durationMs, detail })
      return yield* Effect.failCause(exit.cause)
    })

  const wrapMethods = <T extends Record<string, unknown>>(
    base: T,
    prefix: string,
    names: ReadonlyArray<string>,
    kind: StepLogEntry["kind"],
    screenshotAfter: boolean
  ): T => {
    const out: Record<string, unknown> = { ...base }
    for (const name of names) {
      const fn = base[name] as AnyEffectFn | undefined
      if (typeof fn !== "function") continue
      out[name] = (...args: ReadonlyArray<unknown>) => {
        const line = captureCallerLine()
        const target = args[0]
        const summary = args.slice(0, 2).map(formatArg).filter(Boolean).join(", ")
        const label = `${prefix}.${name}(${summary})`
        const effect = Locator.isLocator(target) && (kind === "action" || kind === "assert")
          ? Effect.andThen(highlightLocator(target, label, kind, CLICK_ACTIONS.has(name)), fn(...args))
          : fn(...args)
        return trackStep(kind, label, effect, screenshotAfter, true, line)
      }
    }
    return out as T
  }

  const wrapPlayCursor = (cursor: Play.Play): Play.Play => {
    const wrappedExpect = Object.assign(
      (target: Locator.Locator) => {
        const base = cursor.expect(target)
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(base)) {
          out[k] = typeof v === "function"
            ? (...args: ReadonlyArray<unknown>) => {
              const line = captureCallerLine()
              const summary = args.slice(0, 1).map(formatArg).filter(Boolean).join(", ")
              const label = `play.expect(${target.selector}).${k}(${summary})`
              return trackStep(
                "assert",
                label,
                Effect.andThen(highlightLocator(target, label, "assert", false), (v as AnyEffectFn)(...args)),
                true,
                true,
                line
              )
            }
            : v
        }
        return out
      },
      cursor.expect
    )

    return {
      ...wrapMethods(cursor as unknown as Record<string, unknown>, "play", PLAY_ACTIONS, "action", true),
      expect: wrappedExpect as unknown as Play.Play["expect"],
      network: {
        ...cursor.network,
        expectExact: ((target: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.expectExact(${formatArg(target)})`,
            (cursor.network.expectExact as AnyEffectFn)(target, opts),
            false,
            true,
            line
          )
        }) as Play.Play["network"]["expectExact"],
        fulfillJson: ((target: unknown, body: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.fulfillJson(${formatArg(target) || "req"}, ${JSON.stringify(body)})`,
            (cursor.network.fulfillJson as AnyEffectFn)(target, body, opts),
            true,
            true,
            line
          )
        }) as Play.Play["network"]["fulfillJson"],
        resolve: ((target: unknown, action: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.resolve(${formatArg(target) || "req"})`,
            (cursor.network.resolve as AnyEffectFn)(target, action, opts),
            true,
            true,
            line
          )
        }) as Play.Play["network"]["resolve"]
      },
      dialogs: {
        ...cursor.dialogs,
        expect: ((spec: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "dialog",
            "play.dialogs.expect(...)",
            (cursor.dialogs.expect as AnyEffectFn)(spec),
            false,
            false,
            line
          )
        }) as Play.Play["dialogs"]["expect"]
      }
    } as Play.Play
  }

  const scope: Record<string, unknown> = {
    __calibrateLine: (stack: string | undefined) => {
      lineOffset = extractPlaygroundLine(stack)
    },
    Effect,
    Layer,
    Schema,
    Duration,
    Option,
    Console: {
      log: (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => onEvent({ _tag: "ConsoleLogged", text: args.map(formatValue).join(" ") })),
      error: (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => onEvent({ _tag: "ConsoleLogged", text: `[error] ${args.map(formatValue).join(" ")}` }))
    },
    Browser,
    BrowserContext,
    Locator: wrapMethods(Locator, "Locator", LOCATOR_ACTIONS, "action", true),
    Page: {
      ...wrapMethods(Page, "Page", ["goto", "setContent"], "action", true),
      evaluate: (...args: ReadonlyArray<unknown>) => {
        const line = captureCallerLine()
        return trackStep(
          "eval",
          typeof args[0] === "function" ? "Page.evaluate(fn)" : "Page.evaluate(Schema, fn)",
          (Page.evaluate as AnyEffectFn)(...args),
          false,
          true,
          line
        )
      }
    },
    Frame,
    Intercept,
    Dialog,
    BrowserError,
    TinyBrowser: wrapMethods(TinyBrowser, "TinyBrowser", ["send"], "bidi", true),
    Bidi: BidiProtocol,
    Expect: wrapMethods(Expect, "Expect", EXPECT_METHODS, "assert", true),
    Play: {
      ...Play,
      make: (opts?: Play.PlayOptions) => Play.make(opts).pipe(Effect.map(wrapPlayCursor))
    },
    Network,
    Dialogs,
    assert: {
      strictEqual: (actual: unknown, expected: unknown, message?: string) => {
        if (!Object.is(actual, expected)) {
          throw new Error(message ?? `Expected ${JSON.stringify(actual)} to strictly equal ${JSON.stringify(expected)}`)
        }
      },
      include: (haystack: string, needle: string, message?: string) => {
        if (!String(haystack).includes(needle)) {
          throw new Error(message ?? `Expected ${JSON.stringify(haystack)} to include ${JSON.stringify(needle)}`)
        }
      }
    }
  }

  let candidate: unknown
  try {
    const keys = Object.keys(scope)
    const factory = new Function(
      ...keys,
      `__calibrateLine(new Error().stack);\n${
        preparePlaygroundSource(code)
      }\nreturn typeof program !== "undefined" ? program : undefined;\n//# sourceURL=${PLAYGROUND_SOURCE_URL}`
    )
    candidate = factory(...keys.map((k) => scope[k]))
  } catch (err) {
    const formatted = formatRunError(err)
    return { ok: false, errorTitle: formatted.title, errorDetail: formatted.detail }
  }

  if (!Effect.isEffect(candidate)) {
    return {
      ok: false,
      errorTitle: "Missing `program` Effect",
      errorDetail: "Define `const program = Effect.gen(function*() { ... })` so the playground knows what to run."
    }
  }

  let ownedBrowser: WasmTinyBrowser | null = null
  let wasmBrowser = options.wasmBrowser
  if (!wasmBrowser) {
    onEvent({ _tag: "EngineStatus", status: "loading" })
    const getTheme = options.getTheme ??
      (() => (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light"))
    const booted = yield* Effect.tryPromise({
      try: () => createBrowserTinyBrowserInstance(getTheme),
      catch: (err) => err instanceof Error ? err.message : String(err)
    }).pipe(
      Effect.result,
      Effect.ensuring(Effect.sync(() => onEvent({ _tag: "EngineStatus", status: "ready" })))
    )
    if (booted._tag === "Failure") {
      return { ok: false, errorTitle: "TinyBrowser WASM failed to boot", errorDetail: booted.failure }
    }
    ownedBrowser = booted.success
    wasmBrowser = booted.success
  }

  const { dispose, layer } = makeTinyBrowserWasmLayer(wasmBrowser, onEvent)

  const exit = yield* Effect.gen(function*() {
    yield* Page.goto(options.initialUrl, { waitUntil: "load" })
    yield* captureFrame
    yield* (candidate as Effect.Effect<
      unknown,
      unknown,
      Page.Page | Frame.Frame | Browser.Browser | BrowserContext.BrowserContext
    >)
    yield* captureFrame
  }).pipe(
    Page.withNew,
    BrowserContext.withNew({ baseUrl: options.baseUrl, viewport: DEMO_VIEWPORT }),
    Browser.withDefaultTimeout("15 seconds"),
    Effect.provide(layer),
    Effect.exit,
    Effect.ensuring(
      Effect.sync(() => {
        onEvent({ _tag: "Highlight", highlight: null })
        dispose()
        try {
          ownedBrowser?.dispose()
        } catch {
          // already disposed
        }
      })
    )
  )

  if (Exit.isSuccess(exit)) return { ok: true, errorTitle: null, errorDetail: null }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return {
      ok: false,
      errorTitle: "Interrupted",
      errorDetail: "Run was stopped."
    }
  }

  const firstFailure = exit.cause.reasons.find((r) => r._tag === "Fail" || r._tag === "Die")
  const err = firstFailure
    ? firstFailure._tag === "Fail"
      ? firstFailure.error
      : firstFailure.defect
    : new Error("Execution failed")
  const formatted = formatRunError(err)
  return { ok: false, errorTitle: formatted.title, errorDetail: formatted.detail }
})
