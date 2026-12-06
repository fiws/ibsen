import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type * as BrowserContext from "../BrowserContext.ts"
import * as BrowserError from "../BrowserError.ts"
import type * as Frame from "../Frame.ts"
import type * as InternalDrivers from "./drivers.ts"
import * as InternalEncoding from "./encoding.ts"
import * as InternalErrors from "./errors.ts"

const POLL_DELAYS: ReadonlyArray<Duration.Duration> = [
  Duration.millis(2),
  Duration.millis(4),
  Duration.millis(8),
  Duration.millis(16),
  Duration.millis(32),
  Duration.millis(50)
]

/** @internal */
export const pollSchedule: Schedule.Schedule<Duration.Duration> = Schedule.fromStepWithMetadata(
  Effect.succeed((meta) => {
    const duration = POLL_DELAYS[Math.min(Math.max(meta.attempt - 1, 0), POLL_DELAYS.length - 1)]
    return Effect.succeed([duration, duration] as const)
  })
)

/** @internal */
export const pollOption = <A, E, R>(
  probe: Effect.Effect<Option.Option<A>, E, R>
): Effect.Effect<A, E, R> =>
  probe.pipe(
    Effect.repeat({
      schedule: pollSchedule,
      until: Option.isSome
    }),
    Effect.map((result) => (result as Option.Some<A>).value)
  )

/** @internal */
export const isDarwin = (): boolean =>
  (globalThis as { readonly process?: { readonly platform?: string } }).process?.platform === "darwin"

/** @internal */
export const BUNDLER_NAME_GUARD = "const __name = (target) => target;"

/** @internal */
export const wrapFunctionDeclaration = (
  fn: (...args: Array<any>) => unknown,
  invocation: string
): string => `function(...args) { ${BUNDLER_NAME_GUARD} return (${fn.toString()})(${invocation}); }`

const STANDARD_ERROR_CTORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError"
])

const serializeJsValue = (value: unknown, seen: Set<object>): Result.Result<string, string> => {
  if (value === undefined) return Result.succeed("undefined")
  if (value === null) return Result.succeed("null")
  switch (typeof value) {
    case "boolean":
      return Result.succeed(value ? "true" : "false")
    case "number":
      if (Number.isNaN(value)) return Result.succeed("NaN")
      if (value === Infinity) return Result.succeed("Infinity")
      if (value === -Infinity) return Result.succeed("-Infinity")
      if (Object.is(value, -0)) return Result.succeed("-0")
      return Result.succeed(String(value))
    case "bigint":
      return Result.succeed(`${value.toString()}n`)
    case "string":
      return Result.succeed(JSON.stringify(value))
    case "object": {
      const tag = Object.prototype.toString.call(value)
      if (value instanceof RegExp || tag === "[object RegExp]") {
        const re = value as RegExp
        return Result.succeed(`new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)})`)
      }
      if (value instanceof Date || tag === "[object Date]") {
        const ms = (value as Date).getTime()
        return Result.succeed(`new Date(${Number.isNaN(ms) ? "NaN" : String(ms)})`)
      }
      if (
        (value instanceof URL || tag === "[object URL]") &&
        typeof (value as { readonly href?: unknown }).href === "string"
      ) {
        return Result.succeed(`new URL(${JSON.stringify((value as URL).href)})`)
      }
      if (value instanceof Uint8Array || tag === "[object Uint8Array]") {
        return Result.succeed(`new Uint8Array([${Array.from(value as Uint8Array).join(",")}])`)
      }
      if (value instanceof Error || tag === "[object Error]") {
        if (seen.has(value)) {
          return Result.fail("Cannot serialize circular structure for browser script")
        }
        const err = value as Error
        const ctor = STANDARD_ERROR_CTORS.has(err.name) ? err.name : "Error"
        const extra: Array<string> = []
        if (err.name !== ctor) extra.push(`name:${JSON.stringify(err.name)}`)
        if (typeof err.stack === "string") extra.push(`stack:${JSON.stringify(err.stack)}`)
        if ("cause" in err && err.cause !== undefined) {
          seen.add(err)
          try {
            const cause = serializeJsValue(err.cause, seen)
            if (Result.isFailure(cause)) return cause
            extra.push(`cause:${cause.success}`)
          } finally {
            seen.delete(err)
          }
        }
        const base = `new ${ctor}(${JSON.stringify(err.message)})`
        return Result.succeed(extra.length > 0 ? `Object.assign(${base},{${extra.join(",")}})` : base)
      }
      if (seen.has(value)) {
        return Result.fail("Cannot serialize circular structure for browser script")
      }
      seen.add(value)
      try {
        if (Array.isArray(value)) {
          const items: Array<string> = []
          for (let i = 0; i < value.length; i++) {
            const item = serializeJsValue(value[i], seen)
            if (Result.isFailure(item)) return item
            items.push(item.success)
          }
          return Result.succeed(`[${items.join(",")}]`)
        }
        if (value instanceof Map || tag === "[object Map]") {
          const pairs: Array<string> = []
          for (const [k, v] of value as Map<unknown, unknown>) {
            const key = serializeJsValue(k, seen)
            if (Result.isFailure(key)) return key
            const val = serializeJsValue(v, seen)
            if (Result.isFailure(val)) return val
            pairs.push(`[${key.success},${val.success}]`)
          }
          return Result.succeed(`new Map([${pairs.join(",")}])`)
        }
        if (value instanceof Set || tag === "[object Set]") {
          const items: Array<string> = []
          for (const v of value as Set<unknown>) {
            const item = serializeJsValue(v, seen)
            if (Result.isFailure(item)) return item
            items.push(item.success)
          }
          return Result.succeed(`new Set([${items.join(",")}])`)
        }
        const proto = Object.getPrototypeOf(value)
        if (proto !== null && proto !== Object.prototype && tag !== "[object Object]") {
          return Result.fail(`Cannot serialize ${tag} argument for browser script`)
        }
        const entries: Array<string> = []
        for (const [k, v] of Object.entries(value)) {
          const val = serializeJsValue(v, seen)
          if (Result.isFailure(val)) return val
          const key = k === "__proto__" ? "[\"__proto__\"]" : JSON.stringify(k)
          entries.push(`${key}:${val.success}`)
        }
        return Result.succeed(`{${entries.join(",")}}`)
      } finally {
        seen.delete(value)
      }
    }
    default:
      return Result.fail(`Cannot serialize ${typeof value} argument for browser script`)
  }
}

/** @internal */
export const formatInitScriptSource = (
  fn: (...args: Array<any>) => void,
  args: ReadonlyArray<unknown>
): Effect.Effect<string, BrowserError.BrowserError> =>
  Effect.suspend(() =>
    Result.gen(function*() {
      const seen = new Set<object>()
      const serializedArgs: Array<string> = []
      for (const arg of args) {
        serializedArgs.push(yield* serializeJsValue(arg, seen))
      }
      return `;(() => { ${BUNDLER_NAME_GUARD} (${fn.toString()})(${serializedArgs.join(",")}); })();`
    }).pipe(
      Result.mapError((exceptionDescription) =>
        InternalErrors.fromReason(
          new BrowserError.EvaluationError({
            text: "Failed to serialize init script arguments",
            exceptionDescription
          })
        )
      ),
      Effect.fromResult
    )
  )

/** @internal */
export const decodeWithJsonSchema = <S extends Schema.Constraint>(
  schema: S
): (value: unknown) => Effect.Effect<S["Type"], Schema.SchemaError, S["DecodingServices"]> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(schema))

/** @internal */
export const testRegExp = (re: RegExp, input: string): boolean => {
  if (re.global || re.sticky) {
    return new RegExp(re.source, re.flags).test(input)
  }
  return re.test(input)
}

/** @internal */
export const matchesStringOrRegExp = (pattern: string | RegExp | undefined, value: string): boolean => {
  if (pattern === undefined) return true
  if (typeof pattern === "string") return value === pattern
  return testRegExp(pattern, value)
}

const matchesUrl = (matcher: string | RegExp | ((url: URL) => boolean), urlStr: string): boolean => {
  if (typeof matcher === "string") return urlStr === matcher || urlStr.includes(matcher)
  if (matcher instanceof RegExp) {
    return testRegExp(matcher, urlStr)
  }
  try {
    return matcher(new URL(urlStr))
  } catch {
    return false
  }
}

const cookieMatchesUrl = (cookie: BrowserContext.Cookie, url: URL): boolean => {
  const host = url.hostname.toLowerCase()
  const domain = cookie.domain.toLowerCase()
  const domainMatch = domain.startsWith(".")
    ? host === domain.slice(1) || host.endsWith(domain)
    : host === domain
  if (!domainMatch) return false
  const cookiePath = cookie.path
  const pathMatch = url.pathname === cookiePath ||
    (url.pathname.startsWith(cookiePath) && (cookiePath.endsWith("/") || url.pathname[cookiePath.length] === "/"))
  if (!pathMatch) return false
  if (cookie.secure && url.protocol !== "https:") return false
  return true
}

/** @internal */
export const addBoundedSet = <A>(set: Set<A>, value: A, maxSize: number): A | undefined => {
  if (set.has(value)) {
    set.delete(value)
    set.add(value)
    return undefined
  }
  let evicted: A | undefined = undefined
  if (set.size >= maxSize) {
    evicted = set.values().next().value
    if (evicted !== undefined) {
      set.delete(evicted)
    }
  }
  set.add(value)
  return evicted
}

/** @internal */
export const setBoundedMap = <K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): K | undefined => {
  if (map.has(key)) {
    map.delete(key)
    map.set(key, value)
    return undefined
  }
  let evicted: K | undefined = undefined
  if (map.size >= maxSize) {
    evicted = map.keys().next().value
    if (evicted !== undefined) {
      map.delete(evicted)
    }
  }
  map.set(key, value)
  return evicted
}

/** @internal */
export const serializeDocumentContent = (): string => {
  let retVal = ""
  if (document.doctype) {
    retVal = new XMLSerializer().serializeToString(document.doctype)
  }
  if (document.documentElement) {
    retVal += document.documentElement.outerHTML
  }
  return retVal
}

/** @internal */
export const makeWaitForUrl = (options: {
  readonly url: Effect.Effect<string, BrowserError.BrowserError>
  readonly waitForLoadState: (state?: Frame.WaitUntil | undefined) => Effect.Effect<void, BrowserError.BrowserError>
  readonly baseUrl?: string | undefined
  readonly defaultTimeout?: Duration.Duration | undefined
}): InternalDrivers.FrameDriver["waitForUrl"] =>
(matcher, waitOptions) => {
  const resolvedRelativeMatcher = typeof matcher === "string" &&
      options.baseUrl !== undefined &&
      (matcher.startsWith("/") || matcher.startsWith("./") || matcher.startsWith("../"))
    ? InternalEncoding.resolveUrl(matcher, options.baseUrl)
    : undefined
  return Effect.gen(function*() {
    const matched = yield* pollOption(
      Effect.map(
        options.url,
        (current) => {
          if (resolvedRelativeMatcher !== undefined) {
            return current === resolvedRelativeMatcher ||
                current.startsWith(`${resolvedRelativeMatcher}?`) ||
                current.startsWith(`${resolvedRelativeMatcher}#`)
              ? Option.some(current)
              : Option.none()
          }
          return matchesUrl(matcher, current) ? Option.some(current) : Option.none()
        }
      )
    )
    if (waitOptions?.waitUntil !== undefined && waitOptions.waitUntil !== "commit") {
      yield* options.waitForLoadState(waitOptions.waitUntil)
    }
    return matched
  }).pipe(InternalErrors.withDefaultTimeout("waitForUrl", undefined, options.defaultTimeout))
}

const WAIT_FUNCTION_SLICE_MS = 1000

/**
 * Shared browser-side `MutationObserver` + exponential-backoff polling helper
 * used by both locator auto-waiting (`internal/locator.ts`) and
 * `waitForFunction` (`makeWaitForFunction`).
 *
 * Uses unpatched native timers stored by `BrowserClock` when installed so paused
 * browser clocks never deadlock automation waits.
 *
 * @internal
 */
export const DOM_WAIT_UNTIL_EXPR = `(checkFn, isReady = (v) => v !== undefined, sliceMs = 500) => {
  const startWait = () => new Promise((resolvePromise, rejectPromise) => {
    const __native = globalThis[Symbol.for("ibsen/clock/native")];
    const _setTimeout = __native ? __native.setTimeout : setTimeout;
    const _clearTimeout = __native ? __native.clearTimeout : clearTimeout;
    const _perfNow = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now.bind(performance)
      : Date.now.bind(Date);
    const nowMs = __native ? __native.performanceNow : _perfNow;
    let done = false, checking = false, queued = false, mutTimer = null, pollTimer = null, obs = null, lastMutAt = 0, delay = 4;
    const deadline = nowMs() + sliceMs;
    const cleanup = () => {
      done = true;
      if (obs) { try { obs.disconnect(); } catch {} obs = null; }
      if (mutTimer !== null) { _clearTimeout(mutTimer); mutTimer = null; }
      if (pollTimer !== null) { _clearTimeout(pollTimer); pollTimer = null; }
    };
    const finish = (v) => { if (!done) { cleanup(); resolvePromise(v); } };
    const fail = (e) => { if (!done) { cleanup(); rejectPromise(e); } };
    const onMut = () => {
      if (done || mutTimer !== null) return;
      const now = nowMs();
      if (now - lastMutAt >= 4) {
        lastMutAt = now;
        run();
      } else {
        mutTimer = _setTimeout(() => {
          mutTimer = null;
          lastMutAt = nowMs();
          run();
        }, 4);
      }
    };
    const handleResult = (res) => {
      checking = false;
      if (done) return;
      if (isReady(res)) { finish(res); return; }
      if (nowMs() >= deadline) { finish(undefined); return; }
      if (queued) { queued = false; onMut(); }
    };
    const run = () => {
      if (done) return;
      if (checking) { queued = true; return; }
      checking = true;
      let res;
      try { res = checkFn(); } catch (e) { fail(e); return; }
      if (res && typeof res.then === "function") {
        res.then(handleResult, fail);
      } else {
        handleResult(res);
      }
    };
    const schedulePoll = () => {
      if (done) return;
      const rem = deadline - nowMs();
      if (rem <= 0) { finish(undefined); return; }
      const wait = Math.min(delay, rem);
      delay = Math.min(delay * 2, 50);
      pollTimer = _setTimeout(() => {
        pollTimer = null;
        run();
        if (!done) schedulePoll();
      }, wait);
    };
    try {
      if (typeof document !== "undefined" && typeof MutationObserver === "function") {
        obs = new MutationObserver(onMut);
        obs.observe(document, { attributes: true, childList: true, subtree: true, characterData: true });
      }
    } catch {}
    schedulePoll();
  });
  const first = checkFn();
  if (first && typeof first.then === "function") {
    return first.then((v) => isReady(v) ? v : startWait());
  }
  return isReady(first) ? first : startWait();
}`

const wrapWaitForFunctionDeclaration = (
  fn: (...args: Array<any>) => unknown
): string =>
  `function(...args) { ${BUNDLER_NAME_GUARD} const __fn = (${fn.toString()}); const __waitUntil = ${DOM_WAIT_UNTIL_EXPR}; return __waitUntil(() => __fn(...args), Boolean, ${WAIT_FUNCTION_SLICE_MS}); }`

/** @internal */
export const makeWaitForFunction = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly callFunction: <R>(
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<R, BrowserError.BrowserError>
  readonly isTransientError: (error: BrowserError.BrowserError) => boolean
  readonly defaultTimeout?: Duration.Duration | undefined
}): InternalDrivers.FrameDriver["waitForFunction"] =>
<Args extends ReadonlyArray<unknown>, R>(
  fn: (...args: Args) => R | Promise<R>,
  ...args: Args
  // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
): Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError> => {
  const functionDeclaration = wrapWaitForFunctionDeclaration(fn)
  return pollOption(
    options.ensureOpen.pipe(
      Effect.andThen(options.callFunction<Awaited<R>>(functionDeclaration, args)),
      Effect.catch((error) =>
        options.isTransientError(error)
          ? Effect.succeed(undefined as Awaited<R>)
          : Effect.fail(error)
      ),
      Effect.map((result) =>
        // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
        result ? Option.some(result as NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>) : Option.none()
      )
    )
  ).pipe(InternalErrors.withDefaultTimeout("waitForFunction", undefined, options.defaultTimeout))
}

/** @internal */
export const filterCookiesByUrls = (
  cookies: ReadonlyArray<BrowserContext.Cookie>,
  urls?: ReadonlyArray<string> | undefined
): ReadonlyArray<BrowserContext.Cookie> => {
  if (urls === undefined || urls.length === 0) return cookies
  const parsedUrls: Array<URL> = []
  for (const u of urls) {
    try {
      parsedUrls.push(new URL(u))
    } catch {
      // ignore invalid filter URL
    }
  }
  return cookies.filter((cookie) => parsedUrls.some((u) => cookieMatchesUrl(cookie, u)))
}

/** @internal */
export const matchesCookieFilter = (
  cookie: { readonly name: string; readonly domain: string; readonly path: string },
  filter: {
    readonly name?: string | RegExp | undefined
    readonly domain?: string | RegExp | undefined
    readonly path?: string | RegExp | undefined
  }
): boolean =>
  matchesStringOrRegExp(filter.name, cookie.name) &&
  matchesStringOrRegExp(filter.domain, cookie.domain) &&
  matchesStringOrRegExp(filter.path, cookie.path)
