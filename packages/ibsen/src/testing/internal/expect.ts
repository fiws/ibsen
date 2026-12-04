import * as Effect from "effect/Effect"
import type * as Frame from "../../Frame.ts"
import type * as Locator from "../../Locator.ts"
import type * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import type * as Play from "../Play.ts"
import type { RunStep } from "./network.ts"
import * as Runtime from "./runtime.ts"

const toAttributeAssertion = (
  locator: Locator.Locator,
  name: string,
  expected: string | RegExp | boolean | null | undefined,
  options?: Expect.ExpectOptions | undefined
): Expect.Assertion<any, any> => Expect.attribute(locator, name, expected === undefined ? true : expected, options)

/** @internal */
export type BindAssertion = <E, R>(
  assertion: Effect.Effect<void, E, R>
) => Effect.Effect<void, E, Exclude<R, Page.Page | Frame.Frame>>

/** @internal */
export const makePlayExpect = (
  runStep: RunStep,
  bindAssertion: BindAssertion,
  rt: Runtime.PlayRuntime
): Play.PlayExpect => {
  const wrapAssertion = <E, R>(
    assertion: Effect.Effect<void, E, R>,
    site: Error,
    label?: string | undefined
  ): Effect.Effect<void, Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> => {
    const stepped = runStep(assertion, label, site)
    const labeled = label !== undefined ? Runtime.setStepLabel(assertion, label) : assertion
    return Runtime.setRawAssertion(stepped, bindAssertion(labeled))
  }

  const makeMatchers = (locator: Locator.Locator, negated: boolean): Play.LocatorExpectMatchers => {
    const run = <E, R>(
      positive: Expect.Assertion<E, R>,
      fn: Function
    ): Effect.Effect<void, Play.PlayError> => {
      const site = Runtime.callSite(fn)
      const assertion = negated ? Expect.not(positive) : positive
      return wrapAssertion(assertion, site) as Effect.Effect<void, Play.PlayError>
    }

    const matchers: Play.LocatorExpectMatchers = {
      toBeVisible: (options) => run(Expect.visible(locator, options), matchers.toBeVisible),
      toBeHidden: (options) => run(Expect.hidden(locator, options), matchers.toBeHidden),
      toBeAttached: (options) => run(Expect.attached(locator, options), matchers.toBeAttached),
      toBeDetached: (options) => run(Expect.detached(locator, options), matchers.toBeDetached),
      toBeInViewport: (options) => run(Expect.inViewport(locator, options), matchers.toBeInViewport),
      toBeEnabled: (options) => run(Expect.enabled(locator, options), matchers.toBeEnabled),
      toBeDisabled: (options) => run(Expect.disabled(locator, options), matchers.toBeDisabled),
      toBeChecked: (options) => run(Expect.checked(locator, options), matchers.toBeChecked),
      toBeUnchecked: (options) => run(Expect.unchecked(locator, options), matchers.toBeUnchecked),
      toBeFocused: (options) => run(Expect.focused(locator, options), matchers.toBeFocused),
      toBeEditable: (options) => run(Expect.editable(locator, options), matchers.toBeEditable),
      toHaveCount: (expected, options) => run(Expect.count(locator, expected, options), matchers.toHaveCount),
      toHaveText: (expected, options) => run(Expect.text(locator, expected, options), matchers.toHaveText),
      toContainText: (expected, options) =>
        run(Expect.containsText(locator, expected, options), matchers.toContainText),
      toHaveTexts: (expected, options) => run(Expect.texts(locator, expected, options), matchers.toHaveTexts),
      toHaveTextContent: (expected, options) =>
        run(Expect.textContent(locator, expected, options), matchers.toHaveTextContent),
      toHaveValue: (expected, options) => run(Expect.value(locator, expected, options), matchers.toHaveValue),
      toHaveAttribute: (name, expected, options) =>
        run(toAttributeAssertion(locator, name, expected, options), matchers.toHaveAttribute),
      toHaveAttributes: (attributes, options) =>
        run(Expect.attributes(locator, attributes, options), matchers.toHaveAttributes),
      toHaveClass: (expected, options) => run(Expect.className(locator, expected, options), matchers.toHaveClass),
      toHaveCss: (property, expected, options) =>
        run(Expect.css(locator, property, expected, options), matchers.toHaveCss)
    }

    return matchers
  }

  const expectFn = ((locator: Locator.Locator): Play.LocatorExpect => {
    const positive = makeMatchers(locator, false)
    const negated = makeMatchers(locator, true)
    return {
      ...positive,
      not: negated
    }
  }) as Play.PlayExpect

  const url = (
    expected: string | RegExp | ((url: URL) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(url)
    return wrapAssertion(Expect.url(expected, options), site)
  }

  const title = (
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(title)
    return wrapAssertion(Expect.title(expected, options), site)
  }

  const notUrl = (
    expected: string | RegExp | ((url: URL) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(notUrl)
    return wrapAssertion(Expect.not(Expect.url(expected, options)), site)
  }

  const notTitle = (
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(notTitle)
    return wrapAssertion(Expect.not(Expect.title(expected, options)), site)
  }

  const all = (
    ...assertions: ReadonlyArray<Effect.Effect<any, any, any>>
  ): Effect.Effect<void, Play.PlayError, any> => {
    const site = Runtime.callSite(all)
    const unwrapped = assertions.map((a) => Runtime.getRawAssertion(a) ?? a)
    return wrapAssertion(Expect.all(...(unwrapped as any)), site)
  }

  const poll = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    check: (value: A) => boolean | void,
    options?: (Expect.ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Effect.Effect<void, Play.PlayError, Exclude<R, Page.Page | Frame.Frame>> => {
    const site = Runtime.callSite(poll)
    return wrapAssertion(Expect.poll(effect, check, options), site)
  }

  const noPageErrors = (): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(noPageErrors)
    const raw = Effect.suspend(() => {
      const errors = rt.getPageErrors()
      if (errors.length === 0) return Effect.void
      return Effect.fail(
        new Expect.AssertionError({
          assertion: "Play.expect.noPageErrors",
          expected: "no uncaught page errors",
          actual: errors.map((e) => e.message).join("; ")
        })
      )
    })
    return wrapAssertion(raw, site, "Play.expect.noPageErrors()")
  }

  const noConsoleErrors = (): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(noConsoleErrors)
    const raw = Effect.suspend(() => {
      const errors = rt.getConsoleErrors()
      if (errors.length === 0) return Effect.void
      return Effect.fail(
        new Expect.AssertionError({
          assertion: "Play.expect.noConsoleErrors",
          expected: "no console errors",
          actual: errors.map((e) => e.text).join("; ")
        })
      )
    })
    return wrapAssertion(raw, site, "Play.expect.noConsoleErrors()")
  }

  return Object.assign(expectFn, {
    url,
    title,
    not: {
      url: notUrl,
      title: notTitle
    },
    all,
    poll,
    noPageErrors,
    noConsoleErrors
  }) as Play.PlayExpect
}
