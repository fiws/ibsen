/**
 * Web-first, auto-retrying browser assertions for {@link Locator.Locator},
 * {@link Frame.Frame}, and {@link Page.Page} state.
 *
 * Every assertion in `Expect` is a standard `Effect` that polls until the
 * target condition holds or the timeout expires (honoring
 * `Browser.DefaultTimeout`, falling back to the browser's configured
 * `defaultTimeout` and then `"5 seconds"` when unset), failing
 * with a structured {@link AssertionError} containing both expected and
 * last-observed state. Assertions compose standalone inside `Effect.gen` tests,
 * via `play.expect(...)` / `play.run(...)`, and can be negated with {@link not}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Function from "effect/Function"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import * as BrowserError from "../BrowserError.ts"
import type * as Frame from "../Frame.ts"
import * as InternalDrivers from "../internal/drivers.ts"
import * as InternalEncoding from "../internal/encoding.ts"
import * as InternalErrors from "../internal/errors.ts"
import * as InternalJs from "../internal/js.ts"
import * as InternalStepRecorder from "../internal/stepRecorder.ts"
import * as Locator from "../Locator.ts"
import * as Page from "../Page.ts"
import * as Runtime from "./internal/runtime.ts"

/**
 * Runtime type identifier for {@link AssertionError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const AssertionErrorTypeId = "~kurogo/testing/Expect/AssertionError" as const

/**
 * Runtime type identifier for {@link Assertion} effects.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const AssertionTypeId = "~kurogo/testing/Expect/Assertion" as const

const DEFAULT_ASSERTION_TIMEOUT = Duration.seconds(5)
const DEFAULT_POLL_INTERVAL = Duration.millis(50)

/**
 * Error produced when an auto-retrying browser assertion fails or times out.
 *
 * @see {@link isAssertionError} for refining unknown values to `AssertionError`
 * @see {@link Assertion} for the assertion effect type that fails with this error
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class AssertionError extends Schema.Error<AssertionError>(
  "kurogo/testing/Expect/AssertionError"
)({
  _tag: Schema.tag("AssertionError"),
  assertion: Schema.String,
  expected: Schema.String,
  actual: Schema.optional(Schema.String),
  selector: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  duration: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [AssertionErrorTypeId] = AssertionErrorTypeId

  override get message(): string {
    const target = this.description !== undefined && this.selector !== undefined
      ? ` [${this.description}] ("${this.selector}")`
      : this.description !== undefined
      ? ` [${this.description}]`
      : this.selector !== undefined
      ? ` ("${this.selector}")`
      : ""
    const lines = [
      `${this.assertion}${target} failed${this.duration !== undefined ? ` after ${this.duration}` : ""}`,
      `  Expected: ${this.expected}`
    ]
    if (this.actual !== undefined) {
      lines.push(`  Received: ${this.actual}`)
    }
    return lines.join("\n")
  }
}

/**
 * Returns whether a value is an {@link AssertionError}.
 *
 * @see {@link AssertionError}
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isAssertionError = (u: unknown): u is AssertionError => Predicate.hasProperty(u, AssertionErrorTypeId)

/**
 * Polling options shared by `Expect` assertions.
 *
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ExpectOptions {
  /** Maximum time to keep retrying before failing with {@link AssertionError}. Overrides `Browser.DefaultTimeout` and browser-level `defaultTimeout`. */
  readonly timeout?: Duration.Input | undefined
  /** Delay between polling attempts. Defaults to `"50 millis"`. */
  readonly interval?: Duration.Input | undefined
}

/**
 * Auto-retrying assertion `Effect` that can be run directly, via
 * `play.run(...)`, or negated via {@link not}.
 *
 * @see {@link isAssertion} for checking whether a value is an `Assertion`
 * @see {@link AssertionError} for the failure type produced on timeout or mismatch
 * @see {@link not} for negating an assertion
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Assertion<out E = BrowserError.BrowserError, out R = never>
  extends Effect.Effect<void, AssertionError | E, R>
{
  readonly [AssertionTypeId]: typeof AssertionTypeId
}

/**
 * Returns whether a value is an `Expect` {@link Assertion}.
 *
 * @see {@link Assertion}
 * @see {@link AssertionTypeId}
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isAssertion = (u: unknown): u is Assertion<unknown, unknown> => Predicate.hasProperty(u, AssertionTypeId)

type ProbeOutcome =
  | { readonly _tag: "Match"; readonly actual: string; readonly cause?: unknown }
  | { readonly _tag: "Mismatch"; readonly actual: string; readonly cause?: unknown }
  | { readonly _tag: "Unavailable"; readonly actual: string; readonly cause?: unknown }

interface ProbeDescriptor<E, R> {
  readonly assertion: string
  readonly expected: string
  readonly negatedExpected: string
  readonly selector?: string | undefined
  readonly description?: string | undefined
  readonly label: string
  readonly probe: Effect.Effect<ProbeOutcome, E, R>
}

interface NegationContext {
  readonly negated: boolean
  readonly timeout: Duration.Input | undefined
  readonly interval: Duration.Input | undefined
  readonly claim: () => boolean
}

const NegationRef: Context.Reference<NegationContext | undefined> = Context.Reference<NegationContext | undefined>(
  "kurogo/testing/Expect/Negation",
  {
    defaultValue: () => undefined
  }
)

const SingleShotRef: Context.Reference<boolean> = Context.Reference<boolean>(
  "kurogo/testing/Expect/SingleShot",
  {
    defaultValue: () => false
  }
)

const makeAssertion = <E, R>(
  effect: Effect.Effect<void, AssertionError | E, R>
): Assertion<E, R> =>
  Object.defineProperty(effect, AssertionTypeId, {
    value: AssertionTypeId,
    enumerable: false
  }) as Assertion<E, R>

const isRetryableProbeError = (error: unknown): boolean => {
  if (Schema.isSchemaError(error)) return true
  if (!BrowserError.isBrowserError(error)) return false
  const tag = error.reason._tag
  if (tag === "TimeoutError" || tag === "StrictModeError") return true
  return InternalErrors.isTransientEvaluationError(error)
}

const resolveTimeout = (
  explicitInput: Duration.Input | undefined
): Effect.Effect<Duration.Duration> => {
  if (explicitInput !== undefined) {
    return Effect.succeed(Duration.fromInputUnsafe(explicitInput))
  }
  return Effect.flatMap(InternalErrors.DefaultTimeout, (ambient) => {
    if (ambient !== undefined) {
      return Effect.succeed(ambient)
    }
    return Effect.map(Effect.serviceOption(Page.Page), (maybePage) => {
      const browserDefault = Option.isSome(maybePage) &&
          typeof maybePage.value === "object" &&
          maybePage.value !== null &&
          InternalDrivers.PageDriverSymbol in maybePage.value
        ? InternalDrivers.getPageDriver(maybePage.value).defaultTimeout
        : undefined
      return browserDefault ?? DEFAULT_ASSERTION_TIMEOUT
    })
  })
}

const pollProbe = <E, R>(
  descriptor: ProbeDescriptor<E, R>,
  options?: ExpectOptions | undefined
): Assertion<E, R> => {
  const effect = Effect.suspend(() =>
    Effect.flatMap(SingleShotRef, (singleShot) =>
      Effect.flatMap(NegationRef, (negation) => {
        const claimed = negation !== undefined && negation.claim()
        const isNegated = claimed && negation.negated
        const effectiveTimeoutInput = singleShot
          ? Duration.zero
          : claimed
          ? negation.timeout ?? options?.timeout
          : options?.timeout
        const effectiveIntervalInput = claimed
          ? negation.interval ?? options?.interval
          : options?.interval

        return Effect.flatMap(resolveTimeout(effectiveTimeoutInput), (timeout) => {
          const interval = effectiveIntervalInput !== undefined
            ? Duration.fromInputUnsafe(effectiveIntervalInput)
            : DEFAULT_POLL_INTERVAL

          let lastActual: string | undefined = undefined
          let lastCause: unknown = undefined

          const makeFailure = (durationLabel?: string): AssertionError =>
            new AssertionError({
              assertion: isNegated ? `Expect.not(${descriptor.assertion})` : descriptor.assertion,
              expected: isNegated ? descriptor.negatedExpected : descriptor.expected,
              ...(lastActual !== undefined ? { actual: lastActual } : {}),
              ...(descriptor.selector !== undefined ? { selector: descriptor.selector } : {}),
              ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
              ...(durationLabel !== undefined ? { duration: durationLabel } : {}),
              ...(lastCause !== undefined ? { cause: lastCause } : {})
            })

          const baseProbe = Effect.provideService(descriptor.probe, NegationRef, undefined)
          const isolatedProbe = !singleShot && effectiveTimeoutInput !== undefined && !Duration.isZero(timeout)
            ? Effect.provideService(baseProbe, InternalErrors.DefaultTimeout, timeout)
            : baseProbe

          const attempt: Effect.Effect<boolean, E, R> = Effect.catch(
            Effect.map(isolatedProbe, (outcome) => {
              lastActual = outcome.actual
              lastCause = outcome.cause
              return isNegated ? outcome._tag === "Mismatch" : outcome._tag === "Match"
            }),
            (error) => {
              if (isRetryableProbeError(error)) {
                lastActual = Runtime.formatUnknown(error)
                lastCause = error
                return Effect.succeed(false)
              }
              return Effect.fail(error)
            }
          )

          if (Duration.isZero(timeout)) {
            return Effect.flatMap(attempt, (matched) =>
              matched ? Effect.void : Effect.fail(makeFailure(Duration.format(timeout))))
          }

          const loop: Effect.Effect<void, E, R> = attempt.pipe(
            Effect.repeat({
              schedule: Schedule.spaced(interval),
              until: (matched) =>
                matched
            }),
            Effect.asVoid
          )

          if (Duration.equals(timeout, Duration.infinity)) {
            return loop
          }

          return Effect.timeoutOrElse(loop, {
            duration: timeout,
            orElse: () => Effect.fail(makeFailure(Duration.format(timeout)))
          })
        })
      }))
  )

  return Runtime.setStepLabel(makeAssertion(effect), descriptor.label)
}

type StrictProbeResult<A> =
  | { readonly status: "none" }
  | { readonly status: "multiple"; readonly count: number }
  | { readonly status: "ok"; readonly value: A }

type VisibilitySnapshot = {
  readonly count: number
  readonly anyVisible: boolean
}

const toStrictOutcome = <A>(
  result: StrictProbeResult<A>,
  evaluate: (value: A) => ProbeOutcome
): ProbeOutcome => {
  if (result.status === "none") {
    return { _tag: "Unavailable", actual: "0 matching elements" }
  }
  if (result.status === "multiple") {
    return { _tag: "Unavailable", actual: `${result.count} matching elements (strict mode violation)` }
  }
  return evaluate(result.value)
}

// Lexical binding provided inside the wrapper emitted by `internal/locator.ts` (`runHelper`).
declare const __h: {
  readonly isVisible: (el: Element) => boolean
  readonly isDisabled: (el: Element) => boolean
}

const probeVisibility = (
  locator: Locator.Locator
): Effect.Effect<VisibilitySnapshot, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): VisibilitySnapshot => ({
    count: els.length,
    anyVisible: els.some((el) => __h.isVisible(el))
  }))

const probeDisabled = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    return { status: "ok", value: __h.isDisabled(els[0]) }
  })

const probeChecked = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly checked?: boolean }
    return {
      status: "ok",
      value: Boolean(el.checked || el.getAttribute("aria-checked") === "true")
    }
  })

const probeFocused = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<boolean> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0]
    return { status: "ok", value: el === el.ownerDocument?.activeElement }
  })

const probeInnerText = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly innerText?: string }
    return { status: "ok", value: el.innerText ?? "" }
  })

const probeInputValue = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & { readonly value?: unknown }
    return { status: "ok", value: String(el.value ?? "") }
  })

const probeAttribute = (
  locator: Locator.Locator,
  name: string
): Effect.Effect<StrictProbeResult<string | null>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, attrName: string): StrictProbeResult<string | null> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      return { status: "ok", value: els[0].getAttribute(attrName) }
    },
    name
  )

const probeAttributes = (
  locator: Locator.Locator,
  names: ReadonlyArray<string>
): Effect.Effect<StrictProbeResult<ReadonlyArray<string | null>>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, attrNames: ReadonlyArray<string>): StrictProbeResult<Array<string | null>> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const out: Array<string | null> = []
      for (const name of attrNames) {
        out.push(els[0].getAttribute(name))
      }
      return { status: "ok", value: out }
    },
    names
  )

const probeInViewport = (
  locator: Locator.Locator,
  ratio?: number | undefined
): Effect.Effect<StrictProbeResult<boolean>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, minRatio: number | null): StrictProbeResult<boolean> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const el = els[0]
      if (!el.isConnected) return { status: "ok", value: false }
      let curDoc: Document | null | undefined = el.ownerDocument
      let curWin: Window | null | undefined = curDoc?.defaultView
      if (!curWin) return { status: "ok", value: false }
      const style = curWin.getComputedStyle(el)
      if (!style || style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") {
        return { status: "ok", value: false }
      }
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) {
        return { status: "ok", value: false }
      }
      const area = rect.width * rect.height
      let left = rect.left
      let top = rect.top
      let right = rect.right
      let bottom = rect.bottom
      while (curWin) {
        const viewportWidth = curWin.innerWidth || curDoc?.documentElement?.clientWidth || 0
        const viewportHeight = curWin.innerHeight || curDoc?.documentElement?.clientHeight || 0
        if (viewportWidth <= 0 || viewportHeight <= 0) {
          return { status: "ok", value: false }
        }
        left = Math.max(left, 0)
        top = Math.max(top, 0)
        right = Math.min(right, viewportWidth)
        bottom = Math.min(bottom, viewportHeight)
        if (right <= left || bottom <= top) {
          return { status: "ok", value: false }
        }
        let frameEl: Element | null = null
        let parentDoc: Document | null | undefined = null
        let parentWin: Window | null | undefined = null
        try {
          frameEl = curWin.frameElement ?? null
          if (frameEl) {
            if (!frameEl.isConnected) return { status: "ok", value: false }
            parentDoc = frameEl.ownerDocument
            parentWin = parentDoc?.defaultView
          }
        } catch {
          break
        }
        if (!frameEl || !parentWin || parentWin === curWin) break
        const frameStyle = typeof parentWin.getComputedStyle === "function"
          ? parentWin.getComputedStyle(frameEl)
          : null
        if (
          frameStyle &&
          (frameStyle.visibility === "hidden" ||
            frameStyle.visibility === "collapse" ||
            frameStyle.display === "none")
        ) {
          return { status: "ok", value: false }
        }
        const frameRect = frameEl.getBoundingClientRect()
        if (frameRect.width <= 0 || frameRect.height <= 0) {
          return { status: "ok", value: false }
        }
        const bl = frameStyle ? parseFloat(frameStyle.borderLeftWidth) || 0 : 0
        const bt = frameStyle ? parseFloat(frameStyle.borderTopWidth) || 0 : 0
        const br = frameStyle ? parseFloat(frameStyle.borderRightWidth) || 0 : 0
        const bb = frameStyle ? parseFloat(frameStyle.borderBottomWidth) || 0 : 0
        const pl = frameStyle ? parseFloat(frameStyle.paddingLeft) || 0 : 0
        const pt = frameStyle ? parseFloat(frameStyle.paddingTop) || 0 : 0
        const pr = frameStyle ? parseFloat(frameStyle.paddingRight) || 0 : 0
        const pb = frameStyle ? parseFloat(frameStyle.paddingBottom) || 0 : 0
        const contentLeft = frameRect.left + bl + pl
        const contentTop = frameRect.top + bt + pt
        const contentRight = frameRect.right - br - pr
        const contentBottom = frameRect.bottom - bb - pb
        if (contentRight <= contentLeft || contentBottom <= contentTop) {
          return { status: "ok", value: false }
        }
        left = Math.max(left + contentLeft, contentLeft)
        top = Math.max(top + contentTop, contentTop)
        right = Math.min(right + contentLeft, contentRight)
        bottom = Math.min(bottom + contentTop, contentBottom)
        if (right <= left || bottom <= top) {
          return { status: "ok", value: false }
        }
        curDoc = parentDoc
        curWin = parentWin
      }
      if (minRatio !== null && minRatio > 0) {
        const visibleArea = (right - left) * (bottom - top)
        return { status: "ok", value: visibleArea / area >= minRatio }
      }
      return { status: "ok", value: true }
    },
    ratio ?? null
  )

const probeEditable = (
  locator: Locator.Locator
): Effect.Effect<
  StrictProbeResult<{ readonly editable: boolean; readonly reason: string }>,
  BrowserError.BrowserError,
  Frame.Frame
> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<{ readonly editable: boolean; readonly reason: string }> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    const el = els[0] as Element & {
      readonly type?: string
      readonly disabled?: boolean
      readonly readOnly?: boolean
      readonly isContentEditable?: boolean
    }
    const tag = (el.tagName || "").toLowerCase()
    const inputType = tag === "input"
      ? (typeof el.type === "string" && el.type.length > 0 ? el.type : el.getAttribute("type") || "text")
        .trim()
        .toLowerCase()
      : ""
    const isEditableInput = tag === "input" &&
      inputType !== "hidden" &&
      inputType !== "button" &&
      inputType !== "submit" &&
      inputType !== "reset" &&
      inputType !== "image" &&
      inputType !== "checkbox" &&
      inputType !== "radio" &&
      inputType !== "file"
    const isFormEditable = isEditableInput || tag === "textarea" || tag === "select"
    const isContentEditable = el.isContentEditable === true
    const role = (el.getAttribute("role") || "").toLowerCase()
    const isEditableRole = role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox"
    if (!isFormEditable && !isContentEditable && !isEditableRole) {
      return { status: "ok", value: { editable: false, reason: "not editable" } }
    }
    if (__h.isDisabled(el)) {
      return { status: "ok", value: { editable: false, reason: "disabled" } }
    }
    const isReadOnly = el.readOnly === true ||
      el.getAttribute("readonly") !== null ||
      el.getAttribute("aria-readonly") === "true"
    if (isReadOnly) {
      return { status: "ok", value: { editable: false, reason: "readonly" } }
    }
    return { status: "ok", value: { editable: true, reason: "editable" } }
  })

const probeTextContent = (
  locator: Locator.Locator
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(locator, (els): StrictProbeResult<string> => {
    if (els.length === 0) return { status: "none" }
    if (els.length > 1) return { status: "multiple", count: els.length }
    return { status: "ok", value: els[0].textContent ?? "" }
  })

const probeCssProperty = (
  locator: Locator.Locator,
  property: string
): Effect.Effect<StrictProbeResult<string>, BrowserError.BrowserError, Frame.Frame> =>
  Locator.evaluateAll(
    locator,
    (els, propName: string): StrictProbeResult<string> => {
      if (els.length === 0) return { status: "none" }
      if (els.length > 1) return { status: "multiple", count: els.length }
      const el = els[0]
      const win = el.ownerDocument?.defaultView
      if (!win) return { status: "ok", value: "" }
      return { status: "ok", value: win.getComputedStyle(el).getPropertyValue(propName).trim() }
    },
    property
  )

// -----------------------------------------------------------------------------
// Locator assertion helpers
// -----------------------------------------------------------------------------

interface LocatorProbeDescriptor {
  readonly assertion: string
  readonly expected: string
  readonly negatedExpected: string
  readonly labelSuffix?: string | undefined
  readonly probe: Effect.Effect<ProbeOutcome, BrowserError.BrowserError, Frame.Frame>
}

const pollLocator = (
  locator: Locator.Locator,
  descriptor: LocatorProbeDescriptor,
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Frame.Frame> =>
  pollProbe(
    {
      assertion: descriptor.assertion,
      expected: descriptor.expected,
      negatedExpected: descriptor.negatedExpected,
      selector: locator.selector,
      description: locator.description,
      label: descriptor.labelSuffix !== undefined
        ? `${descriptor.assertion} ${InternalStepRecorder.formatLocator(locator)} ${descriptor.labelSuffix}`
        : `${descriptor.assertion} ${InternalStepRecorder.formatLocator(locator)}`,
      probe: descriptor.probe
    },
    options
  )

const dualLocator = (
  build: (locator: Locator.Locator) => LocatorProbeDescriptor
): {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} =>
  Function.dual(
    (args) => Locator.isLocator(args[0]),
    (
      locator: Locator.Locator,
      options?: ExpectOptions | undefined
    ): Assertion<BrowserError.BrowserError, Frame.Frame> => pollLocator(locator, build(locator), options)
  )

const dualStrictState = <A>(config: {
  readonly assertion: string
  readonly expected: string
  readonly negatedExpected: string
  readonly probe: (
    locator: Locator.Locator
  ) => Effect.Effect<StrictProbeResult<A>, BrowserError.BrowserError, Frame.Frame>
  readonly evaluate: (value: A) => ProbeOutcome
}): {
  (options?: ExpectOptions | undefined): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (locator: Locator.Locator, options?: ExpectOptions | undefined): Assertion<BrowserError.BrowserError, Frame.Frame>
} =>
  dualLocator((locator) => ({
    assertion: config.assertion,
    expected: config.expected,
    negatedExpected: config.negatedExpected,
    probe: Effect.map(config.probe(locator), (result) => toStrictOutcome(result, config.evaluate))
  }))

const dualStrictMatcher = <A>(config: {
  readonly assertion: string
  readonly expected: (formatted: string) => string
  readonly negatedExpected: (formatted: string) => string
  readonly probe: (
    locator: Locator.Locator
  ) => Effect.Effect<StrictProbeResult<A>, BrowserError.BrowserError, Frame.Frame>
  readonly evaluate: (value: A, expected: string | RegExp) => ProbeOutcome
}): {
  (
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} =>
  Function.dual(
    (args) => Locator.isLocator(args[0]),
    (
      locator: Locator.Locator,
      expected: string | RegExp,
      options?: ExpectOptions | undefined
    ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
      const formatted = Runtime.formatMatcher(expected)
      return pollLocator(
        locator,
        {
          assertion: config.assertion,
          expected: config.expected(formatted),
          negatedExpected: config.negatedExpected(formatted),
          labelSuffix: formatted,
          probe: Effect.map(config.probe(locator), (result) =>
            toStrictOutcome(result, (value) => config.evaluate(value, expected)))
        },
        options
      )
    }
  )

// -----------------------------------------------------------------------------
// Element visibility & presence
// -----------------------------------------------------------------------------

/**
 * Asserts that `locator` resolves to a single visible element in the ambient
 * {@link Frame.Frame}.
 *
 * **Gotchas**
 *
 * - Enforces strict matching when more than one element matches `locator`,
 *   failing with a strict-mode violation consistent with
 *   {@link Locator.waitFor} (`"visible"`).
 * - Matching zero elements is treated as a mismatch rather than unavailable so
 *   negating with {@link not} (`Expect.not(Expect.visible(loc))`) passes once
 *   the element is hidden or detached.
 *
 * **Example** (Waiting for a toast notification to appear)
 *
 * ```ts
 * import { Locator } from "kurogo"
 * import { Expect } from "kurogo/testing"
 *
 * const assertSaved = Expect.visible(Locator.role("status"), { timeout: "3 seconds" })
 * ```
 *
 * @see {@link hidden} for asserting an element is hidden or detached
 * @see {@link not} to negate any assertion
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const visible = dualLocator((locator) => ({
  assertion: "Expect.visible",
  expected: "element to be visible",
  negatedExpected: "element not to be visible",
  probe: Effect.map(probeVisibility(locator), ({ anyVisible, count }): ProbeOutcome => {
    if (count === 0) return { _tag: "Mismatch", actual: "hidden or not found" }
    if (count > 1) return { _tag: "Unavailable", actual: `${count} matching elements (strict mode violation)` }
    return anyVisible ? { _tag: "Match", actual: "visible" } : { _tag: "Mismatch", actual: "hidden" }
  })
}))

/**
 * Asserts that `locator` matches no elements or that none of its matched
 * elements are visible in the ambient {@link Frame.Frame}.
 *
 * **Gotchas**
 *
 * Unlike strict single-element assertions ({@link enabled}, {@link text},
 * {@link value}, etc.), `hidden` allows 0 or multiple matching elements and
 * passes whenever none of them are visible, matching {@link Locator.waitFor}
 * (`"hidden"`).
 *
 * @see {@link visible} for asserting visibility
 * @see {@link detached} for asserting no matching elements exist in the DOM
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const hidden = dualLocator((locator) => ({
  assertion: "Expect.hidden",
  expected: "element to be hidden",
  negatedExpected: "element not to be hidden",
  probe: Effect.map(probeVisibility(locator), ({ anyVisible, count }): ProbeOutcome =>
    count === 0 || !anyVisible
      ? { _tag: "Match", actual: "hidden" }
      : { _tag: "Mismatch", actual: "visible" })
}))

/**
 * Asserts that at least one element matching `locator` is attached to the DOM
 * in the ambient {@link Frame.Frame}.
 *
 * @see {@link detached} for asserting no matching elements are in the DOM
 * @see {@link count} for asserting an exact or predicate-matched element count
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const attached = dualLocator((locator) => ({
  assertion: "Expect.attached",
  expected: "element to be attached to DOM",
  negatedExpected: "element to be detached from DOM",
  probe: Effect.map(Locator.count(locator), (n): ProbeOutcome =>
    n > 0
      ? { _tag: "Match", actual: `${n} matching element${n === 1 ? "" : "s"}` }
      : { _tag: "Mismatch", actual: "0 matching elements" })
}))

/**
 * Asserts that no element matching `locator` is attached to the DOM in the
 * ambient {@link Frame.Frame}.
 *
 * @see {@link attached} for asserting DOM presence
 * @see {@link hidden} for allowing hidden elements to remain in the DOM
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const detached = dualLocator((locator) => ({
  assertion: "Expect.detached",
  expected: "element to be detached from DOM",
  negatedExpected: "element to be attached to DOM",
  probe: Effect.map(Locator.count(locator), (n): ProbeOutcome =>
    n === 0
      ? { _tag: "Match", actual: "0 matching elements" }
      : { _tag: "Mismatch", actual: `${n} matching element${n === 1 ? "" : "s"}` })
}))

/**
 * Asserts that the number of elements matched by `locator` equals `expected`
 * or satisfies the predicate `expected`.
 *
 * @see {@link attached} for asserting at least one matching element
 * @see {@link detached} for asserting zero matching elements
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const count: {
  (
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: number | ((count: number) => boolean),
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const desc = typeof expected === "number" ? String(expected) : "<predicate>"
    return pollLocator(
      locator,
      {
        assertion: "Expect.count",
        expected: `count ${typeof expected === "number" ? `to be ${expected}` : "to satisfy predicate"}`,
        negatedExpected: `count not ${typeof expected === "number" ? `to be ${expected}` : "to satisfy predicate"}`,
        labelSuffix: `(${desc})`,
        probe: Effect.flatMap(Locator.count(locator), (n): Effect.Effect<ProbeOutcome> => {
          if (typeof expected === "number") {
            return Effect.succeed<ProbeOutcome>({ _tag: n === expected ? "Match" : "Mismatch", actual: String(n) })
          }
          return Effect.try(() => expected(n)).pipe(
            Effect.match({
              onFailure: (err): ProbeOutcome => ({
                _tag: "Unavailable",
                actual: Runtime.formatUnknown(err.cause),
                cause: err.cause
              }),
              onSuccess: (ok): ProbeOutcome => ({
                _tag: ok ? "Match" : "Mismatch",
                actual: String(n)
              })
            })
          )
        })
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` intersects the current
 * viewport with non-zero visible area in the ambient {@link Frame.Frame}.
 *
 * **Details**
 *
 * Checks that the element is connected, not hidden via `display: none` or
 * `visibility: hidden`/`collapse`, has non-zero layout dimensions, and overlaps
 * the frame's viewport rectangle (clipped through any same-origin ancestor
 * `<iframe>` viewports). Pass `ratio` (between `0` and `1`) to require at least
 * that fraction of the element's area to be visible in the viewport.
 *
 * **Gotchas**
 *
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 * - Fails immediately with {@link BrowserError.EvaluationError} if `ratio` is
 *   not a finite number between `0` and `1`.
 *
 * @see {@link visible} for asserting visibility regardless of scroll position
 * @see {@link not} to negate any assertion
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const inViewport: {
  (
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    options?: (ExpectOptions & { readonly ratio?: number | undefined }) | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const label = `Expect.inViewport ${InternalStepRecorder.formatLocator(locator)}`
    const ratio = options?.ratio
    if (ratio !== undefined && (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)) {
      return Runtime.setStepLabel(
        makeAssertion(
          Effect.fail(
            InternalErrors.fromReason(
              new BrowserError.EvaluationError({
                text: `Expect.inViewport requires ratio to be a finite number between 0 and 1, received ${
                  String(ratio)
                }`
              })
            )
          )
        ),
        label
      )
    }
    const ratioSuffix = ratio !== undefined && ratio > 0 ? ` (ratio >= ${ratio})` : ""
    return pollLocator(
      locator,
      {
        assertion: "Expect.inViewport",
        expected: `element to be in viewport${ratioSuffix}`,
        negatedExpected: `element not to be in viewport${ratioSuffix}`,
        probe: Effect.map(
          probeInViewport(locator, ratio),
          (result) =>
            toStrictOutcome(result, (inVp): ProbeOutcome => ({
              _tag: inVp ? "Match" : "Mismatch",
              actual: inVp ? "in viewport" : "outside viewport"
            }))
        )
      },
      options
    )
  }
)

// -----------------------------------------------------------------------------
// Element state
// -----------------------------------------------------------------------------

/**
 * Asserts that the strict element matched by `locator` is enabled.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link disabled} for asserting an element is disabled
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const enabled = dualStrictState({
  assertion: "Expect.enabled",
  expected: "element to be enabled",
  negatedExpected: "element not to be enabled",
  probe: probeDisabled,
  evaluate: (isDis) => ({ _tag: !isDis ? "Match" : "Mismatch", actual: !isDis ? "enabled" : "disabled" })
})

/**
 * Asserts that the strict element matched by `locator` is disabled.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link enabled} for asserting an element is enabled
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const disabled = dualStrictState({
  assertion: "Expect.disabled",
  expected: "element to be disabled",
  negatedExpected: "element not to be disabled",
  probe: probeDisabled,
  evaluate: (isDis) => ({ _tag: isDis ? "Match" : "Mismatch", actual: isDis ? "disabled" : "enabled" })
})

/**
 * Asserts that the strict checkbox or radio element matched by `locator` is
 * checked.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link unchecked} for asserting an element is unchecked
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const checked = dualStrictState({
  assertion: "Expect.checked",
  expected: "element to be checked",
  negatedExpected: "element not to be checked",
  probe: probeChecked,
  evaluate: (isChk) => ({ _tag: isChk ? "Match" : "Mismatch", actual: isChk ? "checked" : "unchecked" })
})

/**
 * Asserts that the strict checkbox or radio element matched by `locator` is
 * unchecked.
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link checked} for asserting an element is checked
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const unchecked = dualStrictState({
  assertion: "Expect.unchecked",
  expected: "element to be unchecked",
  negatedExpected: "element not to be unchecked",
  probe: probeChecked,
  evaluate: (isChk) => ({ _tag: !isChk ? "Match" : "Mismatch", actual: isChk ? "checked" : "unchecked" })
})

/**
 * Asserts that the strict element matched by `locator` currently holds DOM
 * focus (`document.activeElement`).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const focused = dualStrictState({
  assertion: "Expect.focused",
  expected: "element to be focused",
  negatedExpected: "element not to be focused",
  probe: probeFocused,
  evaluate: (isFoc) => ({ _tag: isFoc ? "Match" : "Mismatch", actual: isFoc ? "focused" : "not focused" })
})

/**
 * Asserts that the strict element matched by `locator` is enabled and editable
 * in the ambient {@link Frame.Frame}.
 *
 * **Details**
 *
 * Passes for editable `<input>` elements (excluding non-editable types such as
 * `hidden`, `button`, `submit`, `reset`, `image`, `checkbox`, `radio`, and
 * `file`), `<textarea>`, `<select>`, `contenteditable` elements, and ARIA
 * editable roles (`textbox`, `searchbox`, `spinbutton`, `combobox`) that are
 * neither disabled (`disabled`, `:disabled`, case-insensitive `aria-disabled="true"`,
 * or inside an `[inert]` / `[aria-disabled="true" i]` ancestor across shadow roots) nor
 * read-only (`readOnly`, `readonly`, `aria-readonly="true"`).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link enabled} for asserting any element is not disabled
 * @see {@link disabled} for asserting an element is disabled
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const editable = dualStrictState({
  assertion: "Expect.editable",
  expected: "element to be editable",
  negatedExpected: "element not to be editable",
  probe: probeEditable,
  evaluate: ({ editable: isEd, reason }) => ({ _tag: isEd ? "Match" : "Mismatch", actual: reason })
})

// -----------------------------------------------------------------------------
// Element text, values & attributes
// -----------------------------------------------------------------------------

/**
 * Asserts that the strict element matched by `locator` has `innerText`
 * matching `expected` (trimmed exact equality for strings, or regex match).
 *
 * **Gotchas**
 *
 * - String matchers compare trimmed equality (`actual.trim() === expected.trim()`);
 *   unlike {@link value} and {@link attribute}, leading and trailing whitespace
 *   is ignored.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * **Example** (Asserting exact or regex-matched heading text)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 * import { Expect } from "kurogo/testing"
 *
 * const assertHeader = Effect.gen(function*() {
 *   yield* Expect.text(Locator.role("heading", { level: 1 }), "Dashboard")
 *   yield* Locator.role("status").pipe(Expect.text(/^Saved \d+ items$/))
 * })
 * ```
 *
 * @see {@link containsText} for substring matching
 * @see {@link texts} for matching all elements matched by a locator
 * @see {@link value} for exact untrimmed form input value matching
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const text = dualStrictMatcher({
  assertion: "Expect.text",
  expected: (f) => `text ${f}`,
  negatedExpected: (f) => `text not matching ${f}`,
  probe: probeInnerText,
  evaluate: (actual, expected) => ({
    _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
    actual: JSON.stringify(actual)
  })
})

/**
 * Asserts that the strict element matched by `locator` has `innerText`
 * containing `expected` (substring match for strings, or regex match).
 *
 * **Gotchas**
 *
 * Enforces strict single-element matching: matching 0 or more than 1 element
 * fails even when negated with {@link not}.
 *
 * @see {@link text} for exact trimmed text matching
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const containsText = dualStrictMatcher({
  assertion: "Expect.containsText",
  expected: (f) => `text containing ${f}`,
  negatedExpected: (f) => `text not containing ${f}`,
  probe: probeInnerText,
  evaluate: (actual, expected) => ({
    _tag: Runtime.matchesText(actual, expected, "contains") ? "Match" : "Mismatch",
    actual: JSON.stringify(actual)
  })
})

/**
 * Asserts that all elements matched by `locator` have `innerText` values
 * matching `expected` in order.
 *
 * **Gotchas**
 *
 * String entries use trimmed exact equality (`actual.trim() === expected.trim()`)
 * and both the element count and DOM order must match `expected` exactly.
 *
 * @see {@link text} for asserting a single strict element's text
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const texts: {
  (
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: ReadonlyArray<string | RegExp>,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const formatted = `[${expected.map(Runtime.formatMatcher).join(", ")}]`
    return pollLocator(
      locator,
      {
        assertion: "Expect.texts",
        expected: `texts ${formatted}`,
        negatedExpected: `texts not matching ${formatted}`,
        labelSuffix: formatted,
        probe: Effect.map(Locator.allInnerTexts(locator), (actual): ProbeOutcome => {
          const ok = actual.length === expected.length &&
            expected.every((exp, i) => Runtime.matchesText(actual[i], exp, "exact"))
          return { _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(actual) }
        })
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` has DOM `textContent`
 * matching `expected` (trimmed exact equality for strings, or regex match).
 *
 * **When to use**
 *
 * Use to assert raw DOM text on hidden or non-layout elements (such as
 * `display: none` nodes or `<script>`/`<template>`-adjacent text) where
 * layout-aware `innerText` via {@link text} would be empty.
 *
 * **Gotchas**
 *
 * - String matchers compare trimmed equality (`actual.trim() === expected.trim()`),
 *   matching {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link text} for layout-aware rendered `innerText` matching
 * @see {@link containsText} for substring matching on `innerText`
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const textContent = dualStrictMatcher({
  assertion: "Expect.textContent",
  expected: (f) => `textContent ${f}`,
  negatedExpected: (f) => `textContent not matching ${f}`,
  probe: probeTextContent,
  evaluate: (actual, expected) => ({
    _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
    actual: JSON.stringify(actual)
  })
})

/**
 * Asserts that the strict form control matched by `locator` has an input value
 * matching `expected`.
 *
 * **Gotchas**
 *
 * - String matchers compare exact untrimmed equality (`actual === expected`),
 *   unlike {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link text} for trimmed element text matching
 * @see {@link attribute} for HTML attribute matching
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const value = dualStrictMatcher({
  assertion: "Expect.value",
  expected: (f) => `value ${f}`,
  negatedExpected: (f) => `value not matching ${f}`,
  probe: probeInputValue,
  evaluate: (actual, expected) => ({
    _tag: InternalJs.matchesStringOrRegExp(expected, actual) ? "Match" : "Mismatch",
    actual: JSON.stringify(actual)
  })
})

/**
 * Asserts that the strict element matched by `locator` has HTML attribute
 * `name` matching `expected`: a `string` checks exact untrimmed equality, a
 * `RegExp` tests the attribute value, `true` checks attribute presence, and
 * `false` or `null` checks attribute absence.
 *
 * **Gotchas**
 *
 * - String matchers compare exact untrimmed attribute values (`actual === expected`),
 *   unlike {@link text}.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link className} for whitespace-token CSS class matching
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const attribute: {
  (
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    name: string,
    expected: string | RegExp | boolean | null,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const expStr = expected === true
      ? "present"
      : expected === false || expected === null
      ? "absent (null)"
      : Runtime.formatMatcher(expected)
    return pollLocator(
      locator,
      {
        assertion: "Expect.attribute",
        expected: `attribute ${JSON.stringify(name)} to be ${expStr}`,
        negatedExpected: `attribute ${JSON.stringify(name)} not to be ${expStr}`,
        labelSuffix: `${name}=${expStr}`,
        probe: Effect.map(probeAttribute(locator, name), (result) =>
          toStrictOutcome(result, (attr): ProbeOutcome => {
            if (expected === true) {
              return attr !== null
                ? { _tag: "Match", actual: JSON.stringify(attr) }
                : { _tag: "Mismatch", actual: "null" }
            }
            if (expected === false || expected === null) {
              return attr === null
                ? { _tag: "Match", actual: "null" }
                : { _tag: "Mismatch", actual: JSON.stringify(attr) }
            }
            if (attr === null) {
              return { _tag: "Mismatch", actual: "null" }
            }
            return {
              _tag: InternalJs.matchesStringOrRegExp(expected, attr) ? "Match" : "Mismatch",
              actual: JSON.stringify(attr)
            }
          }))
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` satisfies every
 * attribute expectation in `expected` in a single polling check.
 *
 * **Details**
 *
 * Each entry in `expected` checks an HTML attribute on the matched element:
 * a `string` checks exact untrimmed equality, a `RegExp` tests the attribute
 * value, `true` checks attribute presence, and `false` or `null` checks
 * attribute absence. On failure, every mismatched attribute is listed in
 * {@link AssertionError.actual}.
 *
 * **Gotchas**
 *
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link attribute} for asserting a single HTML attribute
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const attributes: {
  (
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    expected: { readonly [name: string]: string | RegExp | boolean | null },
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> => {
    const entries = Object.entries(expected)
    const names = entries.map(([name]) => name)
    const formatExpectedValue = (val: string | RegExp | boolean | null): string =>
      val === true
        ? "present"
        : val === false || val === null
        ? "absent"
        : Runtime.formatMatcher(val)
    const summary = entries.map(([name, val]) => `${name}=${formatExpectedValue(val)}`).join(", ")
    const formattedAttrs = entries.length === 0 ? "{}" : `{ ${summary} }`
    return pollLocator(
      locator,
      {
        assertion: "Expect.attributes",
        expected: `attributes ${formattedAttrs}`,
        negatedExpected: `attributes not matching ${formattedAttrs}`,
        labelSuffix: formattedAttrs,
        probe: Effect.map(
          probeAttributes(locator, names),
          (result) =>
            toStrictOutcome(result, (actualValues): ProbeOutcome => {
              const mismatches: Array<string> = []
              for (let i = 0; i < entries.length; i++) {
                const [name, exp] = entries[i]
                const attr = actualValues[i] ?? null
                if (exp === true) {
                  if (attr === null) mismatches.push(`${name}: expected present, received null`)
                } else if (exp === false || exp === null) {
                  if (attr !== null) mismatches.push(`${name}: expected absent, received ${JSON.stringify(attr)}`)
                } else if (attr === null || !InternalJs.matchesStringOrRegExp(exp, attr)) {
                  mismatches.push(
                    `${name}: expected ${Runtime.formatMatcher(exp)}, received ${
                      attr === null ? "null" : JSON.stringify(attr)
                    }`
                  )
                }
              }
              if (mismatches.length === 0) {
                return {
                  _tag: "Match",
                  actual: entries.map(([name], i) => `${name}=${JSON.stringify(actualValues[i] ?? null)}`).join(", ")
                }
              }
              return {
                _tag: "Mismatch",
                actual: mismatches.join("; ")
              }
            })
        )
      },
      options
    )
  }
)

/**
 * Asserts that the strict element matched by `locator` contains the CSS class
 * token `expected` (when a string) or that its `class` attribute matches
 * `expected` (when a `RegExp`).
 *
 * **Gotchas**
 *
 * - String matchers check for an exact whitespace-separated token in `class`
 *   (so `"act"` does not match `"active"`), whereas `RegExp` matchers test
 *   against the full raw `class` attribute string.
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link attribute} for general HTML attribute assertions
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const className = dualStrictMatcher({
  assertion: "Expect.className",
  expected: (f) => `class ${f}`,
  negatedExpected: (f) => `class not matching ${f}`,
  probe: (locator) => probeAttribute(locator, "class"),
  evaluate: (attr, expected) => {
    const raw = attr ?? ""
    const ok = expected instanceof RegExp
      ? InternalJs.matchesStringOrRegExp(expected, raw)
      : raw.split(/\s+/).filter(Boolean).includes(expected)
    return { _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(raw) }
  }
})

/**
 * Asserts that the strict element matched by `locator` has computed CSS
 * property `property` matching `expected` via
 * `getComputedStyle(el).getPropertyValue(property)`.
 *
 * **Gotchas**
 *
 * - Pass standard kebab-case CSS property names (for example
 *   `"background-color"`, `"font-size"`, or `"--theme-accent"`), not camelCase.
 * - Browsers serialize computed colors in `rgb(...)`/`rgba(...)` form and
 *   lengths in pixels (`"16px"`).
 * - Enforces strict single-element matching: matching 0 or more than 1 element
 *   fails even when negated with {@link not}.
 *
 * @see {@link className} for CSS class token matching
 * @see {@link attribute} for HTML attribute matching
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const css: {
  (
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): (locator: Locator.Locator) => Assertion<BrowserError.BrowserError, Frame.Frame>
  (
    locator: Locator.Locator,
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => Locator.isLocator(args[0]),
  (
    locator: Locator.Locator,
    property: string,
    expected: string | RegExp,
    options?: ExpectOptions | undefined
  ): Assertion<BrowserError.BrowserError, Frame.Frame> =>
    pollLocator(
      locator,
      {
        assertion: "Expect.css",
        expected: `CSS property ${JSON.stringify(property)} to be ${Runtime.formatMatcher(expected)}`,
        negatedExpected: `CSS property ${JSON.stringify(property)} not to be ${Runtime.formatMatcher(expected)}`,
        labelSuffix: `${property}=${Runtime.formatMatcher(expected)}`,
        probe: Effect.map(probeCssProperty(locator, property), (result) =>
          toStrictOutcome(result, (actual): ProbeOutcome => ({
            _tag: InternalJs.matchesStringOrRegExp(expected, actual) ? "Match" : "Mismatch",
            actual: JSON.stringify(actual)
          })))
      },
      options
    )
)

// -----------------------------------------------------------------------------
// Page assertions
// -----------------------------------------------------------------------------

const isAbsoluteUrl = (value: string): boolean => /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(value)

const pollUrlMatcher = (
  matcher: string | RegExp | ((url: URL) => boolean),
  label: string,
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> => {
  const display = InternalDrivers.formatUrlMatcher(matcher)
  return pollProbe(
    {
      assertion: "Expect.url",
      expected: `URL matching ${display}`,
      negatedExpected: `URL not matching ${display}`,
      label,
      probe: Effect.flatMap(Page.url, (actual): Effect.Effect<ProbeOutcome> => {
        if (typeof matcher !== "function") {
          const ok = InternalJs.matchesStringOrRegExp(matcher, actual)
          return Effect.succeed<ProbeOutcome>({ _tag: ok ? "Match" : "Mismatch", actual: JSON.stringify(actual) })
        }
        return Effect.try(() => new URL(actual)).pipe(
          Effect.matchEffect({
            onFailure: () => Effect.succeed<ProbeOutcome>({ _tag: "Mismatch", actual: JSON.stringify(actual) }),
            onSuccess: (parsedUrl) =>
              Effect.try(() => matcher(parsedUrl)).pipe(
                Effect.match({
                  onFailure: (err): ProbeOutcome => ({
                    _tag: "Unavailable",
                    actual: Runtime.formatUnknown(err.cause),
                    cause: err.cause
                  }),
                  onSuccess: (ok): ProbeOutcome => ({
                    _tag: ok ? "Match" : "Mismatch",
                    actual: JSON.stringify(actual)
                  })
                })
              )
          })
        )
      })
    },
    options
  )
}

/**
 * Asserts that the ambient {@link Page.Page} URL matches `expected` (exact
 * string, `RegExp`, or predicate on `URL`).
 *
 * **Details**
 *
 * Relative string URLs (such as `"/orders"`, `"./settings"`, or `"items/1"`)
 * are resolved against the owning `BrowserContext`'s `baseUrl` when configured,
 * matching `Page.goto`, `Page.waitForUrl`, and `Play.make({ url })`. Absolute
 * URLs, `RegExp` matchers, predicate functions, and contexts without a
 * `baseUrl` are matched directly without rewriting.
 *
 * **Gotchas**
 *
 * - String matchers require exact URL equality (after optional `baseUrl`
 *   resolution) rather than substring matching.
 * - When `expected` is a predicate, unparseable URL strings are treated as a
 *   mismatch; exceptions thrown by the predicate are captured in
 *   {@link AssertionError} (`actual` and `cause`) and retried until timeout.
 *
 * @see {@link title} for asserting the page document title
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const url = (
  expected: string | RegExp | ((url: URL) => boolean),
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> => {
  const label = `Expect.url ${InternalDrivers.formatUrlMatcher(expected)}`
  if (typeof expected !== "string" || isAbsoluteUrl(expected)) {
    return pollUrlMatcher(expected, label, options)
  }
  const effect = Effect.flatMap(Page.Page, (page) => {
    const baseUrl = InternalDrivers.getContextDriver(InternalDrivers.getPageDriver(page).context).baseUrl
    const resolved = baseUrl !== undefined ? InternalEncoding.resolveUrl(expected, baseUrl) : expected
    return pollUrlMatcher(resolved, label, options)
  })
  return Runtime.setStepLabel(makeAssertion(effect), label)
}

/**
 * Asserts that the ambient {@link Page.Page} document title matches `expected`.
 *
 * **Gotchas**
 *
 * String matchers compare trimmed equality (`actual.trim() === expected.trim()`).
 *
 * @see {@link url} for asserting the page URL
 *
 * @stability experimental
 * @category assertions
 * @since 0.1.0
 */
export const title = (
  expected: string | RegExp,
  options?: ExpectOptions | undefined
): Assertion<BrowserError.BrowserError, Page.Page> =>
  pollProbe(
    {
      assertion: "Expect.title",
      expected: `title ${Runtime.formatMatcher(expected)}`,
      negatedExpected: `title not matching ${Runtime.formatMatcher(expected)}`,
      label: `Expect.title ${Runtime.formatMatcher(expected)}`,
      probe: Effect.map(Page.title, (actual): ProbeOutcome => ({
        _tag: Runtime.matchesText(actual, expected, "exact") ? "Match" : "Mismatch",
        actual: JSON.stringify(actual)
      }))
    },
    options
  )

// -----------------------------------------------------------------------------
// Combinators
// -----------------------------------------------------------------------------

type NegatableAssertion<A, E, R> =
  & Effect.Effect<A, E, R>
  & ([Types.NoInfer<A>] extends [void] ? [AssertionError] extends [Types.NoInfer<E>] ? unknown
    : "Expect.not requires an Effect whose error channel includes AssertionError"
    : "Expect.not requires an assertion Effect returning void")

const extractAssertionError = (cause: Cause.Cause<unknown>): AssertionError | undefined => {
  if (Cause.hasDies(cause) || Cause.hasInterrupts(cause)) return undefined
  const error = Cause.findErrorOption(cause)
  return Option.isSome(error) && isAssertionError(error.value) ? error.value : undefined
}

const makeFallbackAssertionError = (
  negated: boolean,
  lastError: AssertionError | undefined,
  lastActual: string | undefined,
  duration?: string
): AssertionError => {
  if (!negated && lastError !== undefined) {
    return new AssertionError({
      assertion: lastError.assertion,
      expected: lastError.expected,
      ...(lastError.actual !== undefined ? { actual: lastError.actual } : {}),
      ...(lastError.selector !== undefined ? { selector: lastError.selector } : {}),
      ...(lastError.description !== undefined ? { description: lastError.description } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(lastError.cause !== undefined ? { cause: lastError.cause } : {})
    })
  }
  return new AssertionError({
    assertion: "Expect.not",
    expected: negated ? "assertion not to succeed" : "assertion to succeed",
    ...(lastActual !== undefined ? { actual: lastActual } : {}),
    ...(duration !== undefined ? { duration } : {})
  })
}

/**
 * Negates any single `Expect` {@link Assertion} (including assertions wrapped
 * with combinators such as `Effect.withSpan`, `Effect.tap`, or `Browser.withDefaultTimeout`),
 * polling until the negated condition holds.
 *
 * **Details**
 *
 * Propagates negation through a fiber-local `Context.Reference` so built-in
 * `Expect` probes invert their single-attempt outcome (`Match` <-> `Mismatch`)
 * and pass immediately once the negated condition holds—even across arbitrary
 * `Effect` wrappers. Double negation (`Expect.not(Expect.not(assertion))`)
 * cleanly restores positive semantics, and any `{ timeout, interval }` options
 * on inner assertions are preserved unless overridden by outer `options`.
 *
 * **Gotchas**
 *
 * - Intended to wrap a single assertion, not multi-assertion sequences such as
 *   `a.pipe(Effect.andThen(b))`; use {@link all} to compose multiple
 *   assertions.
 * - Negating strict single-element assertions ({@link text},
 *   {@link textContent}, {@link enabled}, {@link editable}, {@link value},
 *   {@link attribute}, {@link css}, {@link inViewport}, etc.) still fails when
 *   0 or more than 1 element matches; use {@link hidden} or {@link detached} to
 *   assert absence.
 * - Custom non-probe {@link Assertion} effects (or composite assertions such as
 *   {@link all}) fall back to running the full inner `Effect` on each attempt
 *   and invert only {@link AssertionError} failures; other errors, defects, and
 *   interruptions propagate without being inverted.
 *
 * **Example** (Negating an assertion with polling)
 *
 * ```ts
 * import { Locator } from "kurogo"
 * import { Expect } from "kurogo/testing"
 *
 * const waitUntilSpinnerGone = Expect.not(Expect.visible(Locator.role("progressbar")))
 * ```
 *
 * @see {@link hidden} for asserting an element is hidden or absent
 * @see {@link detached} for asserting an element is removed from the DOM
 * @see {@link all} for combining multiple assertions concurrently
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const not: {
  (options?: ExpectOptions | undefined): <A, E, R>(
    assertion: NegatableAssertion<A, E, R>
  ) => Assertion<Exclude<E, AssertionError>, R>
  <E, R>(assertion: Assertion<E, R>, options?: ExpectOptions | undefined): Assertion<E, R>
  <A, E, R>(
    assertion: NegatableAssertion<A, E, R>,
    options?: ExpectOptions | undefined
  ): Assertion<Exclude<E, AssertionError>, R>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <E, R>(
    assertion: Effect.Effect<void, AssertionError | E, R>,
    options?: ExpectOptions | undefined
  ): Assertion<E, R> => {
    const innerLabel = Runtime.getStepLabel(assertion)
    const stepLabel = innerLabel !== undefined ? `Expect.not(${innerLabel})` : "Expect.not"

    const effect: Effect.Effect<void, AssertionError | E, R> = Effect.suspend(() =>
      Effect.flatMap(NegationRef, (parent) => {
        const hasParent = parent !== undefined && parent.claim()
        const nextNegated = hasParent ? !parent.negated : true
        const nextTimeoutInput = hasParent ? parent.timeout ?? options?.timeout : options?.timeout
        const nextIntervalInput = hasParent ? parent.interval ?? options?.interval : options?.interval

        return Effect.flatMap(resolveTimeout(nextTimeoutInput), (timeout) => {
          const interval = nextIntervalInput !== undefined
            ? Duration.fromInputUnsafe(nextIntervalInput)
            : DEFAULT_POLL_INTERVAL

          let claimed = false
          let lastActual: string | undefined = undefined
          let lastError: AssertionError | undefined = undefined

          const ctx: NegationContext = {
            negated: nextNegated,
            timeout: nextTimeoutInput,
            interval: nextIntervalInput,
            claim: () => claimed ? false : (claimed = true)
          }

          const evaluateExit = (
            exit: Exit.Exit<void, AssertionError | E>
          ): Effect.Effect<boolean, AssertionError | E> => {
            if (Exit.isSuccess(exit)) {
              lastActual = "assertion succeeded"
              lastError = undefined
              return Effect.succeed(!nextNegated)
            }
            const err = extractAssertionError(exit.cause)
            if (err !== undefined) {
              lastActual = err.actual ?? err.message
              lastError = err
              return Effect.succeed(nextNegated)
            }
            return Effect.failCause(exit.cause)
          }

          const run = Effect.flatMap(
            Effect.exit(Effect.provideService(assertion, NegationRef, ctx)),
            (firstExit) => {
              if (claimed) {
                return Exit.isSuccess(firstExit) ? Effect.void : Effect.failCause(firstExit.cause)
              }
              return Effect.flatMap(evaluateExit(firstExit), (matched) => {
                if (matched) return Effect.void
                if (Duration.isZero(timeout)) {
                  return Effect.fail(
                    makeFallbackAssertionError(nextNegated, lastError, lastActual, Duration.format(timeout))
                  )
                }
                const retry = Effect.exit(Effect.provideService(assertion, NegationRef, undefined)).pipe(
                  Effect.flatMap(evaluateExit)
                )
                return Effect.sleep(interval).pipe(
                  Effect.andThen(retry.pipe(Effect.repeat({ schedule: Schedule.spaced(interval), until: (ok) => ok }))),
                  Effect.asVoid
                )
              })
            }
          )

          if (Duration.isZero(timeout) || Duration.equals(timeout, Duration.infinity)) {
            return run
          }

          // Only fire the fallback timeout if no inner `pollProbe` claimed `NegationRef`,
          // so an inner assertion's explicit timeout (e.g. 10s) isn't cut off by an ambient 5s timeout.
          const guard = Effect.sleep(timeout).pipe(
            Effect.flatMap(() =>
              claimed
                ? Effect.never
                : Effect.fail(makeFallbackAssertionError(nextNegated, lastError, lastActual, Duration.format(timeout)))
            )
          )

          return Effect.raceFirst(run, guard)
        })
      })
    )

    return Runtime.setStepLabel(makeAssertion(effect), stepLabel)
  }
)

type VoidAssertion<T> = T extends Effect.Effect<infer A, any, any> ? [A] extends [void] ? unknown
  : "Expect.all requires assertion Effects returning void"
  : never

type ExtractAssertionError<T> = T extends Assertion<infer E, any> ? E
  : T extends Effect.Effect<any, infer E, any> ? Exclude<E, AssertionError>
  : never

type ExtractAssertionContext<T> = T extends Effect.Effect<any, any, infer R> ? R : never

const formatIndentedFailure = (index: number, error: AssertionError): string => {
  const lines = error.message.split("\n")
  const head = `    ${index + 1}. ${lines[0]}`
  const rest = lines.slice(1).map((line) => `      ${line}`)
  return [head, ...rest].join("\n")
}

/**
 * Runs all `assertions` concurrently and reports every failing
 * {@link AssertionError} together in a single aggregated {@link AssertionError}.
 *
 * **When to use**
 *
 * Use to verify multiple independent assertions together in one step (for
 * example visibility, text, computed styles, and URL) without paying sequential
 * timeouts or stopping at the first assertion failure.
 *
 * **Details**
 *
 * Executes all `assertions` in parallel and aggregates every failed
 * {@link AssertionError} into one formatted error listing each failing
 * assertion's 1-based index and full diagnostic message, attaching the
 * underlying error (or array of errors) to `cause`. Returns an
 * {@link Assertion} with an automatic step label so it composes directly with
 * `play.run(...)` and `play.expect.all(...)`.
 *
 * **Gotchas**
 *
 * - Non-{@link AssertionError} failures (such as closed-page `BrowserError`s or
 *   custom errors), defects, and interruptions fail fast and interrupt the
 *   remaining assertions instead of being aggregated.
 * - Negating `Expect.all(...)` with {@link not} isolates inner assertions so
 *   `Expect.not(Expect.all(a, b))` passes when any inner assertion fails rather
 *   than negating each assertion individually.
 *
 * **Example** (Verifying multiple page and locator assertions in parallel)
 *
 * ```ts
 * import { Locator } from "kurogo"
 * import { Expect } from "kurogo/testing"
 *
 * const assertCheckoutReady = Expect.all(
 *   Expect.url(/\/checkout$/),
 *   Expect.visible(Locator.role("heading", { name: "Checkout" })),
 *   Expect.enabled(Locator.role("button", { name: "Place order" }))
 * )
 * ```
 *
 * @see {@link not} for negating assertions
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const all: <const Assertions extends ReadonlyArray<Effect.Effect<any, any, any>>>(
  ...assertions: Assertions & { readonly [K in keyof Assertions]: VoidAssertion<Types.NoInfer<Assertions[K]>> }
) => Assertion<ExtractAssertionError<Assertions[number]>, ExtractAssertionContext<Assertions[number]>> = (
  ...assertions: ReadonlyArray<Effect.Effect<any, any, any>>
) => {
  const labels = assertions.map((a, i) => Runtime.getStepLabel(a) ?? `assertion #${i + 1}`)
  const stepLabel = assertions.length === 0
    ? "Expect.all()"
    : labels.length <= 3
    ? `Expect.all(${labels.join(", ")})`
    : `Expect.all(${assertions.length} assertions)`

  type ItemOutcome =
    | { readonly _tag: "Passed" }
    | { readonly _tag: "Failed"; readonly index: number; readonly error: AssertionError }

  const runAllOnce = (singleShot: boolean) =>
    Effect.flatMap(
      Effect.forEach(
        assertions,
        (assertion, index) =>
          Effect.provideService(assertion, NegationRef, undefined).pipe(
            (eff) => singleShot ? Effect.provideService(eff, SingleShotRef, true) : eff,
            Effect.as<ItemOutcome>({ _tag: "Passed" }),
            Effect.catch((error) =>
              isAssertionError(error)
                ? Effect.succeed<ItemOutcome>({ _tag: "Failed", index, error })
                : Effect.fail(error)
            )
          ),
        { concurrency: "unbounded" }
      ),
      (outcomes) => {
        const failures = outcomes.filter(
          (o): o is { readonly _tag: "Failed"; readonly index: number; readonly error: AssertionError } =>
            o._tag === "Failed"
        )
        if (failures.length === 0) return Effect.void
        const total = assertions.length
        return Effect.fail(
          new AssertionError({
            assertion: "Expect.all",
            expected: `all ${total} assertion${total === 1 ? "" : "s"} to pass`,
            actual: `${failures.length} of ${total} failed:\n${
              failures.map(({ error, index }) => formatIndentedFailure(index, error)).join("\n")
            }`,
            cause: failures.length === 1 ? failures[0].error : failures.map((f) => f.error)
          })
        )
      }
    )

  const effect = Effect.suspend(() => {
    if (assertions.length === 0) return Effect.void
    return Effect.flatMap(NegationRef, (negation) => {
      if (negation === undefined || !negation.negated || !negation.claim()) {
        return runAllOnce(false)
      }
      return Effect.flatMap(resolveTimeout(negation.timeout), (timeout) => {
        const interval = negation.interval !== undefined
          ? Duration.fromInputUnsafe(negation.interval)
          : DEFAULT_POLL_INTERVAL
        const makeNegatedFailure = () =>
          new AssertionError({
            assertion: "Expect.not",
            expected: "assertion to fail",
            actual: "assertion succeeded",
            duration: Duration.format(timeout)
          })
        const probeAnyFailed = Effect.matchEffect(runAllOnce(true), {
          onFailure: (err) => isAssertionError(err) ? Effect.succeed(true) : Effect.fail(err),
          onSuccess: () => Effect.succeed(false)
        })
        if (Duration.isZero(timeout)) {
          return Effect.flatMap(probeAnyFailed, (ok) => ok ? Effect.void : Effect.fail(makeNegatedFailure()))
        }
        const loop = probeAnyFailed.pipe(
          Effect.repeat({ schedule: Schedule.spaced(interval), until: (ok) => ok }),
          Effect.asVoid
        )
        return Duration.equals(timeout, Duration.infinity)
          ? loop
          : Effect.timeoutOrElse(loop, {
            duration: timeout,
            orElse: () => Effect.fail(makeNegatedFailure())
          })
      })
    })
  })

  return Runtime.setStepLabel(makeAssertion(effect), stepLabel)
}

type PromisePollCheckError =
  "Expect.poll check callback must not return a Promise; return a boolean, void, or an Effect instead"

const PROMISE_POLL_CHECK_ERROR: PromisePollCheckError =
  "Expect.poll check callback must not return a Promise; return a boolean, void, or an Effect instead"

type PollCheckError<Ret> = 0 extends 1 & Ret ? never
  : [Ret] extends [never] ? never
  : Ret extends Effect.Effect<any, infer E, any> ? 0 extends 1 & E ? never : Extract<E, BrowserError.BrowserError>
  : never

/**
 * Service requirements extracted from a {@link poll} check callback return type
 * (`never` for synchronous callbacks or `any`).
 *
 * @see {@link poll}
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type PollCheckContext<Ret> = 0 extends 1 & Ret ? never
  : [Ret] extends [never] ? never
  : Ret extends Effect.Effect<any, any, infer R> ? R
  : never

type ValidPollEffectValue<A> = 0 extends 1 & A ? unknown
  : [Extract<A, PromiseLike<any>>] extends [never] ? [A] extends [boolean | void] ? unknown
    : "Expect.poll check Effect must succeed with boolean or void"
  : PromisePollCheckError

/**
 * Type-level constraint validating the return type `Ret` of a {@link poll}
 * check callback: accepts `boolean`, `void`, `Effect<boolean | void>`, or
 * unions thereof, and rejects `PromiseLike` values and other return types.
 *
 * @see {@link poll}
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type PollCheckReturn<Ret> = 0 extends 1 & Ret ? unknown
  : [Extract<Ret, PromiseLike<any>>] extends [never] ? [Exclude<Ret, boolean | void>] extends [never] ? unknown
    : [Exclude<Ret, boolean | void>] extends [Effect.Effect<infer A, any, any>] ? ValidPollEffectValue<A>
    : "Expect.poll check must return boolean, void, or Effect<boolean | void>"
  : PromisePollCheckError

const rejectThenable = (value: unknown): Effect.Effect<never> | undefined =>
  Runtime.rejectThenable(value, PROMISE_POLL_CHECK_ERROR)

const evaluatePollCheckValue = (val: unknown, result: unknown): Effect.Effect<ProbeOutcome> => {
  const rejected = rejectThenable(result)
  if (rejected !== undefined) return rejected
  return Effect.succeed<ProbeOutcome>({
    _tag: result === false ? "Mismatch" : "Match",
    actual: Runtime.formatUnknown(val)
  })
}

const runPollCheck = <A>(
  val: A,
  check: (value: A) => unknown
): Effect.Effect<ProbeOutcome, BrowserError.BrowserError, any> => {
  let result: unknown
  try {
    result = check(val)
  } catch (err) {
    return Effect.succeed<ProbeOutcome>({
      _tag: "Mismatch",
      actual: Runtime.formatUnknown(err),
      cause: err
    })
  }
  if (!Effect.isEffect(result)) {
    return evaluatePollCheckValue(val, result)
  }
  return Effect.flatMap(Effect.exit(result), (exit) => {
    if (Exit.isSuccess(exit)) {
      return evaluatePollCheckValue(val, exit.value)
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return Effect.failCause(exit.cause as Cause.Cause<never>)
    }
    let retryableBrowserError: BrowserError.BrowserError | undefined = undefined
    for (const reason of exit.cause.reasons) {
      if (Cause.isFailReason(reason) && BrowserError.isBrowserError(reason.error)) {
        if (!isRetryableProbeError(reason.error)) {
          return Effect.fail(reason.error)
        }
        retryableBrowserError ??= reason.error
      }
    }
    if (retryableBrowserError !== undefined) {
      return Effect.fail(retryableBrowserError)
    }
    const err = Cause.squash(exit.cause)
    return Effect.succeed<ProbeOutcome>({
      _tag: "Mismatch",
      actual: Runtime.formatUnknown(err),
      cause: err
    })
  })
}

/**
 * Repeatedly executes `effect` and validates its result with `check` until
 * `check` succeeds or the timeout expires.
 *
 * **When to use**
 *
 * Use to turn any `kurogo` query (such as {@link Page.evaluate},
 * `BrowserContext.cookies`, or {@link Locator.boundingBox}) into a web-first
 * auto-retrying assertion compatible with any assertion library (`assert`,
 * Vitest `expect`, boolean predicates, or Effectful checks).
 *
 * **Details**
 *
 * `check` may return synchronously (`boolean | void`), return an `Effect`
 * succeeding with `boolean | void`, or conditionally return either. It passes
 * when the resolved value is `true` or `undefined` without failing or throwing.
 * Returning `false`, throwing synchronously, or returning an `Effect` that
 * fails (with a non-`BrowserError`) or dies triggers a retry until the deadline
 * expires, capturing the last error or value in {@link AssertionError}
 * (`actual` and `cause`). Service requirements from an effectful `check` are
 * added to the returned {@link Assertion}.
 *
 * **Gotchas**
 *
 * - For `effect`, only retryable errors ({@link Schema.SchemaError},
 *   `TimeoutError`, `StrictModeError`, and transient execution-context or
 *   detached-frame `EvaluationError`/`ProtocolError`) are retried; all other
 *   failures fail immediately without retrying.
 * - For an effectful `check`, interruptions propagate immediately, retryable
 *   `BrowserError`s retry without counting as a mismatch under {@link not},
 *   and non-retryable `BrowserError`s (such as a closed page) fail immediately
 *   and propagate in the typed error channel. Other typed failures and defects
 *   from `check` are retried as mismatches.
 * - Returning a `Promise` or thenable (such as an `async` callback), either
 *   directly or as the value of an `Effect`, is rejected at the type level and
 *   fails immediately as a `TypeError` defect at runtime (with unhandled
 *   rejections suppressed) rather than silently passing.
 * - A `check` callback returning `undefined` passes; only failing, throwing,
 *   or returning `false` triggers a retry.
 * - `timeout: "0 millis"` executes a single attempt without sleeping;
 *   {@link Duration.infinity} polls indefinitely until `check` passes or the
 *   fiber is interrupted.
 *
 * **Example** (Polling a Schema-decoded DOM snapshot)
 *
 * ```ts
 * import { Page } from "kurogo"
 * import { Expect } from "kurogo/testing"
 * import { Schema } from "effect"
 *
 * const OrderBoard = Schema.Struct({
 *   count: Schema.Int,
 *   status: Schema.String
 * })
 *
 * const assertConfirmed = Page.evaluate(OrderBoard, () => ({
 *   count: Number(document.querySelector("[data-testid='count']")?.textContent),
 *   status: document.querySelector("[role='status']")?.textContent ?? ""
 * })).pipe(
 *   Expect.poll(
 *     (board) => board.count === 1 && board.status === "confirmed",
 *     { label: "order board confirmed" }
 *   )
 * )
 * ```
 *
 * @see {@link not} for negating a polled assertion
 * @see {@link Assertion}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const poll: {
  <A, Ret>(
    check: (value: A) => Ret & PollCheckReturn<Types.NoInfer<Ret>>,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): <E, R>(effect: Effect.Effect<A, E, R>) => Assertion<E | PollCheckError<Ret>, R | PollCheckContext<Ret>>
  <A, E, R, Ret>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => Ret & PollCheckReturn<Types.NoInfer<Ret>>,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Assertion<E | PollCheckError<Ret>, R | PollCheckContext<Ret>>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, Ret>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => Ret,
    options?: (ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Assertion<E | PollCheckError<Ret>, R | PollCheckContext<Ret>> => {
    const label = options?.label ?? "Expect.poll"
    return pollProbe(
      {
        assertion: label,
        expected: "polled check to pass",
        negatedExpected: "polled check not to pass",
        label,
        probe: Effect.flatMap(effect, (val) => runPollCheck(val, check)) as Effect.Effect<
          ProbeOutcome,
          E | PollCheckError<Ret>,
          R | PollCheckContext<Ret>
        >
      },
      options
    )
  }
)
