import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type * as Locator from "../Locator.ts"

/** @internal */
export interface StepRecorder {
  readonly record: (label: string) => void
}

/** @internal */
export const StepRecorder: Context.Reference<StepRecorder | undefined> = Context.Reference<StepRecorder | undefined>(
  "kurogo/internal/StepRecorder",
  {
    defaultValue: () => undefined
  }
)

/** @internal */
export const formatLocator = (locator: Locator.Locator): string =>
  locator.description !== undefined ? `[${locator.description}]` : `"${locator.selector}"`

/** @internal */
export const formatTextValue = (value: string | Redacted.Redacted<string>): string => {
  if (Redacted.isRedacted(value)) return "<redacted>"
  const truncated = value.length > 60 ? `${value.slice(0, 57)}...` : value
  return JSON.stringify(truncated)
}

/** @internal */
export const withRecord = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label: () => string
): Effect.Effect<A, E, R> =>
  Effect.flatMap(StepRecorder, (recorder) => {
    if (recorder !== undefined) {
      recorder.record(label())
    }
    return effect
  })
