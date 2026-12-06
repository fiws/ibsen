import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import type * as BrowserError from "../BrowserError.ts"
import type * as Intercept from "../Intercept.ts"
import * as InternalEncoding from "./encoding.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export const ActionTypeId = "~ibsen/Intercept/Action" as const

/** @internal */
export const isAction = (u: unknown): u is Intercept.Action => Predicate.hasProperty(u, ActionTypeId)

const StageSymbol = Symbol.for("ibsen/Intercept/stage")
const PatternSymbol = Symbol.for("ibsen/Intercept/pattern")
const UnstagedMatchesSymbol = Symbol.for("ibsen/Intercept/unstagedMatches")
const ReplaceHeadersSymbol = Symbol.for("ibsen/Intercept/replaceHeaders")
const RemovedHeadersSymbol = Symbol.for("ibsen/Intercept/removedHeaders")

interface StagedMatcherFn {
  (request: Intercept.InterceptedRequest): boolean
  readonly [StageSymbol]?: Intercept.RequestStage | undefined
  readonly [PatternSymbol]?: CompiledPatternSpec | undefined
  readonly [UnstagedMatchesSymbol]?: ((request: Intercept.InterceptedRequest) => boolean) | undefined
}

interface OverrideHeadersMetadata {
  readonly [ReplaceHeadersSymbol]?: true | undefined
  readonly [RemovedHeadersSymbol]?: ReadonlyArray<string> | undefined
}

/** @internal */
export const hasReplaceHeaders = (action: unknown): boolean =>
  typeof action === "object" && action !== null && (action as OverrideHeadersMetadata)[ReplaceHeadersSymbol] === true

/** @internal */
export const markReplaceHeaders = <A extends Intercept.RequestOverrides>(action: A): A =>
  Object.defineProperty(action, ReplaceHeadersSymbol, { value: true, enumerable: false })

/** @internal */
export const getRemovedHeaders = (action: unknown): ReadonlyArray<string> =>
  typeof action === "object" && action !== null
    ? (action as OverrideHeadersMetadata)[RemovedHeadersSymbol] ?? []
    : []

/** @internal */
export const markRemovedHeaders = <A extends object>(
  action: A,
  names: ReadonlyArray<string>
): A =>
  names.length === 0
    ? action
    : Object.defineProperty(action, RemovedHeadersSymbol, { value: names, enumerable: false })

/** @internal */
export const withStage = (
  matcher: Intercept.Matcher,
  stage: Intercept.RequestStage
): Intercept.Matcher => {
  if (typeof matcher === "string") {
    return { urlPattern: matcher, stage }
  }
  if (matcher instanceof RegExp) {
    const unstaged = (request: Intercept.InterceptedRequest): boolean => InternalJs.testRegExp(matcher, request.url)
    const fn: StagedMatcherFn = Object.assign(
      (request: Intercept.InterceptedRequest): boolean => request.stage === stage && unstaged(request),
      { [StageSymbol]: stage, [UnstagedMatchesSymbol]: unstaged }
    )
    return fn
  }
  if (typeof matcher === "function") {
    const existing = matcher as StagedMatcherFn
    const existingPattern = existing[PatternSymbol]
    const unstaged = existing[UnstagedMatchesSymbol] ?? matcher
    const fn: StagedMatcherFn = Object.assign(
      (request: Intercept.InterceptedRequest): boolean => request.stage === stage && unstaged(request),
      existingPattern !== undefined
        ? {
          [StageSymbol]: stage,
          [PatternSymbol]: { ...existingPattern, stage },
          [UnstagedMatchesSymbol]: unstaged
        }
        : { [StageSymbol]: stage, [UnstagedMatchesSymbol]: unstaged }
    )
    return fn
  }
  return { ...matcher, stage }
}

/** @internal */
export const withFilter = (
  base: Intercept.Matcher,
  predicate: (request: Intercept.InterceptedRequest) => boolean
): Intercept.Matcher => {
  const compiledBase = compileMatcherParts(base)
  const unstaged = (request: Intercept.InterceptedRequest): boolean =>
    compiledBase.unstagedMatches(request) && predicate(request)
  const fn: StagedMatcherFn = Object.assign(
    (request: Intercept.InterceptedRequest): boolean => compiledBase.matches(request) && predicate(request),
    {
      [PatternSymbol]: compiledBase.pattern,
      [UnstagedMatchesSymbol]: unstaged,
      ...(compiledBase.pattern.stage !== undefined ? { [StageSymbol]: compiledBase.pattern.stage } : {})
    }
  )
  return fn
}

/** @internal */
export interface CompiledPatternSpec {
  readonly urlPattern?: string | undefined
  readonly resourceTypes?: ReadonlyArray<Intercept.ResourceType> | undefined
  readonly stage?: Intercept.RequestStage | undefined
}

/** @internal */
export interface CompiledMatcher {
  readonly pattern: CompiledPatternSpec
  readonly matches: (request: Intercept.InterceptedRequest) => boolean
}

interface CompiledMatcherParts extends CompiledMatcher {
  readonly unstagedMatches: (request: Intercept.InterceptedRequest) => boolean
}

const escapeRegex = (ch: string): string => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const ANY_DIR = "(?:.*/)?"
const ANY_SLASH = ".*/"

interface BraceFrame {
  readonly alternatives: Array<string>
  current: string
  lastToken: "other" | "any" | "anySlash" | "anyDir"
}

const appendAny = (frame: BraceFrame): void => {
  if (frame.lastToken === "anyDir") {
    frame.current = `${frame.current.slice(0, -ANY_DIR.length)}.*`
  } else if (frame.lastToken === "anySlash") {
    frame.current = `${frame.current.slice(0, -ANY_SLASH.length)}[^/\\n]*/.*`
  } else {
    frame.current += ".*"
  }
  frame.lastToken = "any"
}

const compileUrlPattern = (pattern: string): { readonly re: RegExp; readonly canPushDown: boolean } => {
  const glob = pattern.includes("**")
  const stack: Array<BraceFrame> = [{ alternatives: [], current: "", lastToken: "other" }]
  let hasBrace = false
  let i = 0
  while (i < pattern.length) {
    const frame = stack[stack.length - 1]
    const ch = pattern[i]
    if (ch === "\\" && i + 1 < pattern.length) {
      frame.current += escapeRegex(pattern[i + 1])
      frame.lastToken = "other"
      i += 2
    } else if (ch === "*") {
      const start = i
      while (pattern[i] === "*") i += 1
      const starCount = i - start
      if (glob && starCount === 2 && pattern[i] === "/") {
        if (frame.lastToken === "other") {
          frame.current += ANY_DIR
          frame.lastToken = "anyDir"
        }
        i += 1
      } else if (!glob || starCount >= 2) {
        appendAny(frame)
      } else {
        frame.current += "[^/]*"
        frame.lastToken = "other"
      }
    } else if (ch === "/") {
      frame.current += "/"
      frame.lastToken = frame.lastToken === "any" ? "anySlash" : "other"
      i += 1
    } else if (ch === "?") {
      frame.current += "."
      frame.lastToken = "other"
      i += 1
    } else if (ch === "{") {
      stack.push({ alternatives: [], current: "", lastToken: "other" })
      i += 1
    } else if (ch === "," && stack.length > 1) {
      frame.alternatives.push(frame.current)
      frame.current = ""
      frame.lastToken = "other"
      i += 1
    } else if (ch === "}" && stack.length > 1) {
      stack.pop()
      frame.alternatives.push(frame.current)
      const parent = stack[stack.length - 1]
      if (frame.alternatives.length >= 2) {
        hasBrace = true
        parent.current += `(?:${frame.alternatives.join("|")})`
      } else {
        parent.current += `\\{${frame.alternatives[0]}\\}`
      }
      parent.lastToken = "other"
      i += 1
    } else {
      frame.current += escapeRegex(ch)
      frame.lastToken = "other"
      i += 1
    }
  }
  while (stack.length > 1) {
    const frame = stack.pop()!
    frame.alternatives.push(frame.current)
    stack[stack.length - 1].current += `\\{${frame.alternatives.join(",")}`
  }
  return {
    re: new RegExp(`^${stack[0].current}$`),
    canPushDown: !hasBrace && !glob
  }
}

const compileMatcherParts = (matcher: Intercept.Matcher): CompiledMatcherParts => {
  if (typeof matcher === "string") {
    const { canPushDown, re } = compileUrlPattern(matcher)
    const unstagedMatches = (request: Intercept.InterceptedRequest): boolean => re.test(request.url)
    return {
      pattern: canPushDown ? { urlPattern: matcher } : {},
      matches: (request) => request.stage === "request" && unstagedMatches(request),
      unstagedMatches
    }
  }

  if (matcher instanceof RegExp) {
    const unstagedMatches = (request: Intercept.InterceptedRequest): boolean =>
      InternalJs.testRegExp(matcher, request.url)
    return {
      pattern: {},
      matches: (request) => request.stage === "request" && unstagedMatches(request),
      unstagedMatches
    }
  }

  if (typeof matcher === "function") {
    const staged = matcher as StagedMatcherFn
    const unstagedMatches = staged[UnstagedMatchesSymbol] ?? matcher
    const pattern = staged[PatternSymbol]
    if (pattern !== undefined) {
      return {
        pattern,
        matches: matcher,
        unstagedMatches
      }
    }
    const stage = staged[StageSymbol]
    return {
      pattern: stage !== undefined ? { stage } : {},
      matches: matcher,
      unstagedMatches
    }
  }

  const stage = matcher.stage ?? "request"
  const rawUrlPattern = matcher.urlPattern
  const compiledUrl = rawUrlPattern === undefined ? undefined : compileUrlPattern(rawUrlPattern)
  const urlCanPushDown = compiledUrl === undefined || compiledUrl.canPushDown
  const urlRe = compiledUrl?.re

  const resourceTypes: ReadonlyArray<Intercept.ResourceType> | undefined = matcher.resourceType === undefined
    ? undefined
    : Array.isArray(matcher.resourceType)
    ? matcher.resourceType
    : [matcher.resourceType]

  const pattern: CompiledPatternSpec = {
    ...(urlCanPushDown && rawUrlPattern !== undefined ? { urlPattern: rawUrlPattern } : {}),
    ...(resourceTypes !== undefined && resourceTypes.length > 0 ? { resourceTypes } : {}),
    stage
  }

  const unstagedMatches = (request: Intercept.InterceptedRequest): boolean => {
    if (resourceTypes !== undefined && !resourceTypes.includes(request.resourceType)) return false
    if (urlRe !== undefined && !urlRe.test(request.url)) return false
    return true
  }

  return {
    pattern,
    matches: (request) => request.stage === stage && unstagedMatches(request),
    unstagedMatches
  }
}

const compileMatcher = (matcher: Intercept.Matcher): CompiledMatcher => {
  const { matches, pattern } = compileMatcherParts(matcher)
  return { pattern, matches }
}

/** @internal */
export interface InterceptorEntry {
  readonly id: number
  readonly groupId?: number | undefined
  readonly compiled: CompiledMatcher
  readonly handler: (request: Intercept.InterceptedRequest) => Effect.Effect<Intercept.Action>
}

/** @internal */
export interface PausedRequest {
  readonly request: Intercept.InterceptedRequest
  readonly responseStatusCode?: number | undefined
  readonly responseHeaderEntries?: ReadonlyArray<InternalEncoding.HeaderEntry> | undefined
}

/** @internal */
export interface InterceptDriver {
  readonly sync: (entries: ReadonlyArray<InterceptorEntry>) => Effect.Effect<void, BrowserError.BrowserError>
  readonly disable: Effect.Effect<void>
  readonly subscribePaused: Effect.Effect<
    Stream.Stream<PausedRequest, BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >
  readonly subscribeAdditionalPaused?:
    | Effect.Effect<
      Stream.Stream<PausedRequest, BrowserError.BrowserError>,
      BrowserError.BrowserError,
      Scope.Scope
    >
    | undefined
  readonly continueRequest: (
    requestId: Intercept.RequestId,
    overrides: Intercept.RequestOverrides
  ) => Effect.Effect<void>
  readonly continueResponse: (
    requestId: Intercept.RequestId,
    overrides: Intercept.RequestOverrides,
    responseStatusCode?: number | undefined
  ) => Effect.Effect<void>
  readonly fulfillRequest: (
    requestId: Intercept.RequestId,
    response: {
      readonly status: number
      readonly statusText?: string | undefined
      readonly headers: ReadonlyArray<InternalEncoding.HeaderEntry>
      readonly bodyBase64?: string | undefined
      readonly stage: Intercept.RequestStage
      readonly responseStatusCode?: number | undefined
    }
  ) => Effect.Effect<void>
  readonly failRequest: (
    requestId: Intercept.RequestId,
    reason: Intercept.ErrorReason
  ) => Effect.Effect<void>
}

const bodyToBase64 = Effect.fnUntraced(function*(
  body: HttpBody.HttpBody | string | Uint8Array | undefined
): Effect.fn.Return<{ readonly base64?: string | undefined; readonly contentType?: string | undefined }, unknown> {
  if (body === undefined) return {}
  if (typeof body === "string") {
    return { base64: Base64.encode(body) }
  }
  if (body instanceof Uint8Array) {
    return { base64: Base64.encode(body) }
  }
  if (!HttpBody.isHttpBody(body)) {
    return { base64: Base64.encode(String(body)) }
  }
  switch (body._tag) {
    case "Empty":
      return {}
    case "Uint8Array":
      return { base64: Base64.encode(body.body), contentType: body.contentType }
    case "Raw": {
      const raw = body.body
      if (typeof raw === "string") {
        return { base64: Base64.encode(raw), contentType: body.contentType }
      }
      if (raw instanceof Uint8Array) {
        return { base64: Base64.encode(raw), contentType: body.contentType }
      }
      const serialized = yield* Effect.try(() => {
        const result = JSON.stringify(raw)
        if (result === undefined) {
          throw new TypeError("Cannot serialize non-JSON raw response body")
        }
        return result
      })
      return { base64: Base64.encode(serialized), contentType: body.contentType }
    }
    case "Stream": {
      const chunks = yield* Stream.runCollect(body.stream)
      let total = 0
      for (const chunk of chunks) total += chunk.byteLength
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      return { base64: Base64.encode(merged), contentType: body.contentType }
    }
    case "FormData": {
      const response = new Response(body.formData)
      const contentType = response.headers.get("content-type") ?? body.contentType
      const buffer = yield* Effect.tryPromise(() => response.arrayBuffer())
      return { base64: Base64.encode(new Uint8Array(buffer)), contentType }
    }
  }
})

const mergeOverrides = (
  base: Intercept.RequestOverrides,
  next: Intercept.RequestOverrides
): Intercept.RequestOverrides => {
  const nextReplaces = hasReplaceHeaders(next)
  const baseReplaces = hasReplaceHeaders(base)
  const baseRemoved = getRemovedHeaders(base)
  const nextRemoved = getRemovedHeaders(next)
  const nextHeaders = next.headers !== undefined ? InternalEncoding.headerEntriesFromInput(next.headers) : undefined
  let headers: Array<InternalEncoding.HeaderEntry> | undefined = nextHeaders !== undefined
    ? nextReplaces || base.headers === undefined
      ? nextHeaders
      : InternalEncoding.mergeHeaderEntries(InternalEncoding.headerEntriesFromInput(base.headers), nextHeaders)
    : nextReplaces
    ? undefined
    : base.headers !== undefined
    ? InternalEncoding.headerEntriesFromInput(base.headers)
    : undefined
  if (headers !== undefined && nextRemoved.length > 0) {
    const removedNow = new Set(nextRemoved)
    headers = headers.filter(([name]) => !removedNow.has(name))
  }
  const removedSet = new Set<string>(nextReplaces ? [] : baseRemoved)
  if (nextHeaders !== undefined) {
    for (const [key] of nextHeaders) {
      removedSet.delete(key)
    }
  }
  for (const name of nextRemoved) {
    removedSet.add(name)
  }
  let merged: Intercept.RequestOverrides = {
    url: next.url ?? base.url,
    method: next.method ?? base.method,
    headers,
    postData: next.postData ?? base.postData
  }
  if (nextReplaces || baseReplaces) {
    merged = markReplaceHeaders(merged)
  }
  if (removedSet.size > 0) {
    merged = markRemovedHeaders(merged, Array.from(removedSet))
  }
  return merged
}

const resolveEffectiveHeaders = (
  request: Intercept.InterceptedRequest,
  overrides: Intercept.RequestOverrides,
  responseHeaderEntries?: ReadonlyArray<InternalEncoding.HeaderEntry> | undefined
): ReadonlyArray<InternalEncoding.HeaderEntry> | undefined => {
  const replaceHeaders = hasReplaceHeaders(overrides)
  const removed = getRemovedHeaders(overrides)
  if (overrides.headers === undefined && removed.length === 0) {
    return undefined
  }
  const baseHeaders: ReadonlyArray<InternalEncoding.HeaderEntry> = replaceHeaders
    ? []
    : request.stage === "response"
    ? responseHeaderEntries ??
      (Option.isSome(request.responseHeaders)
        ? InternalEncoding.headerEntriesFromInput(request.responseHeaders.value)
        : [])
    : InternalEncoding.headerEntriesFromInput(request.headers)
  let resolved = overrides.headers !== undefined
    ? InternalEncoding.mergeHeaderEntries(baseHeaders, InternalEncoding.headerEntriesFromInput(overrides.headers))
    : baseHeaders
  if (removed.length > 0) {
    const removedSet = new Set(removed)
    resolved = resolved.filter(([name]) => !removedSet.has(name))
  }
  return resolved
}

const resolveContinueOverrides = (
  request: Intercept.InterceptedRequest,
  overrides: Intercept.RequestOverrides,
  responseHeaderEntries?: ReadonlyArray<InternalEncoding.HeaderEntry> | undefined
): Intercept.RequestOverrides => {
  const effectiveHeaders = resolveEffectiveHeaders(request, overrides, responseHeaderEntries)
  if (effectiveHeaders === undefined) return overrides
  return { ...overrides, headers: effectiveHeaders }
}

const applyOverridesToRequest = (
  request: Intercept.InterceptedRequest,
  overrides: Intercept.RequestOverrides,
  responseHeaderEntries?: ReadonlyArray<InternalEncoding.HeaderEntry> | undefined
): Intercept.InterceptedRequest => {
  const effectiveHeaders = resolveEffectiveHeaders(request, overrides, responseHeaderEntries)
  if (
    overrides.url === undefined &&
    overrides.method === undefined &&
    effectiveHeaders === undefined &&
    overrides.postData === undefined
  ) {
    return request
  }
  const normalizedHeaders = effectiveHeaders !== undefined ? Headers.fromInput(effectiveHeaders) : undefined
  return {
    ...request,
    url: overrides.url ?? request.url,
    method: overrides.method ?? request.method,
    headers: request.stage === "request" && normalizedHeaders !== undefined
      ? normalizedHeaders
      : request.headers,
    postData: overrides.postData !== undefined
      ? Option.some(
        typeof overrides.postData === "string"
          ? overrides.postData
          : InternalEncoding.decodeUtf8(overrides.postData)
      )
      : request.postData,
    responseHeaders: request.stage === "response" && normalizedHeaders !== undefined
      ? Option.some(normalizedHeaders)
      : request.responseHeaders
  }
}

/**
 * Orders entries within a single tier (page or context) for evaluation:
 * later registrations take precedence over earlier registrations (LIFO),
 * while rules belonging to the same `Route` registration (`groupId`) evaluate
 * in declaration order (first-match-wins).
 */
const orderedForEvaluation = (entries: ReadonlyArray<InterceptorEntry>): ReadonlyArray<InterceptorEntry> => {
  const result: Array<InterceptorEntry> = []
  let i = entries.length - 1
  while (i >= 0) {
    const groupId = entries[i].groupId
    if (groupId === undefined) {
      result.push(entries[i])
      i -= 1
    } else {
      let start = i
      while (start > 0 && entries[start - 1].groupId === groupId) {
        start -= 1
      }
      for (let j = start; j <= i; j++) {
        result.push(entries[j])
      }
      i = start - 1
    }
  }
  return result
}

/** @internal */
export interface InterceptManager {
  readonly addRoute: <R>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>
  readonly syncExternal: (entries: ReadonlyArray<InterceptorEntry>) => Effect.Effect<void, BrowserError.BrowserError>
  readonly close: Effect.Effect<void>
}

/** @internal */
export const makeRouteEntries = Effect.fnUntraced(function*<R>(
  groupId: number,
  allocateId: () => number,
  route: Intercept.Route<R>
): Effect.fn.Return<ReadonlyArray<InterceptorEntry>, never, R> {
  const services = yield* Effect.context<R>()
  return route.rules.map((rule): InterceptorEntry => ({
    id: allocateId(),
    groupId,
    compiled: compileMatcher(rule.matcher),
    handler: (request) =>
      Effect.suspend(() => {
        const result = rule.handler(request)
        if (isAction(result)) return Effect.succeed(result)
        return Effect.provideContext(result, services)
      })
  }))
})

/** @internal */
export const makeInterceptManager = Effect.fnUntraced(function*(options: {
  readonly driver: InterceptDriver
  readonly initialExternal?: ReadonlyArray<InterceptorEntry> | undefined
  readonly ensureOpen?: Effect.Effect<void, BrowserError.BrowserError> | undefined
}): Effect.fn.Return<InterceptManager, BrowserError.BrowserError, Scope.Scope> {
  const { driver } = options
  const ensureOpen = options.ensureOpen ?? Effect.void
  const pageScope = yield* Scope.Scope
  const reconcileSemaphore = yield* Semaphore.make(1)
  let nextId = 1
  let nextGroupId = 1
  const localEntries: Array<InterceptorEntry> = []
  let externalEntries: ReadonlyArray<InterceptorEntry> = options.initialExternal ?? []
  let enabled = false
  let listenerScope: Scope.Closeable | undefined = undefined
  interface InFlightEntry {
    readonly requestId: Intercept.RequestId
    readonly stage: Intercept.RequestStage
    readonly responseStatusCode?: number | undefined
    settledBy: "handler" | "release" | undefined
    readonly done: Deferred.Deferred<void>
  }
  const inFlight = new Set<InFlightEntry>()

  const allEntries = (): ReadonlyArray<InterceptorEntry> => [...externalEntries, ...localEntries]

  const evaluationEntries = (): ReadonlyArray<InterceptorEntry> => [
    ...orderedForEvaluation(localEntries),
    ...orderedForEvaluation(externalEntries)
  ]

  const continuePaused = (
    requestId: Intercept.RequestId,
    stage: Intercept.RequestStage,
    overrides: Intercept.RequestOverrides,
    responseStatusCode?: number | undefined
  ): Effect.Effect<void> =>
    stage === "response"
      ? driver.continueResponse(requestId, overrides, responseStatusCode)
      : driver.continueRequest(requestId, overrides)

  const handlePaused = Effect.fnUntraced(function*(paused: PausedRequest) {
    const { request, responseHeaderEntries, responseStatusCode } = paused
    const { requestId, stage } = request
    const done = yield* Deferred.make<void>()
    const info: InFlightEntry = { requestId, stage, responseStatusCode, settledBy: undefined, done }
    inFlight.add(info)

    const entries = evaluationEntries()
    let overrides: Intercept.RequestOverrides = {}
    let currentRequest = request

    const continueWith = (next: Intercept.RequestOverrides): Effect.Effect<void> =>
      continuePaused(
        requestId,
        stage,
        resolveContinueOverrides(request, next, responseHeaderEntries),
        responseStatusCode
      )

    const settle = (effect: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (info.settledBy !== undefined) return Effect.void
        info.settledBy = "handler"
        return effect
      })

    yield* Effect.gen(function*() {
      // Evaluate page registrations before context registrations; newest registration first,
      // and rules inside a single Route registration in declaration order (first-match-wins).
      for (const entry of entries) {
        if (!entry.compiled.matches(currentRequest)) continue

        const action = yield* entry.handler(currentRequest)
        if (action._tag === "Fallback") {
          overrides = mergeOverrides(overrides, action)
          currentRequest = applyOverridesToRequest(request, overrides, responseHeaderEntries)
          continue
        }

        if (action._tag === "Abort") {
          yield* settle(driver.failRequest(requestId, action.reason))
          return
        }

        if (action._tag === "Fulfill") {
          const encodedExit = yield* Effect.exit(bodyToBase64(action.body))
          if (Exit.isFailure(encodedExit)) {
            if (Cause.hasInterruptsOnly(encodedExit.cause)) {
              return yield* Effect.failCause(encodedExit.cause)
            }
            yield* settle(driver.failRequest(requestId, "failed"))
            return
          }
          const encoded = encodedExit.value
          const headers = action.headers !== undefined
            ? InternalEncoding.headerEntriesFromInput(action.headers)
            : []
          const removedHeaders = getRemovedHeaders(action)
          if (
            encoded.contentType !== undefined &&
            !removedHeaders.includes("content-type") &&
            !headers.some(([name]) => name === "content-type")
          ) {
            headers.push(["content-type", encoded.contentType])
          }
          yield* settle(
            driver.fulfillRequest(requestId, {
              status: action.status,
              statusText: action.statusText,
              headers,
              bodyBase64: encoded.base64,
              stage,
              responseStatusCode
            })
          )
          return
        }

        if (action._tag === "Proceed") {
          yield* settle(continueWith(mergeOverrides(overrides, action)))
          return
        }
      }

      yield* settle(continueWith(overrides))
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logDebug("Intercept handler failed; continuing paused request", cause)
      ),
      Effect.ensuring(
        settle(continueWith(overrides)).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              inFlight.delete(info)
              return Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            })
          )
        )
      )
    )
  })

  const releaseAllInFlight = Effect.suspend(() =>
    Effect.forEach(
      Array.from(inFlight),
      (info) => {
        if (info.settledBy === "handler") {
          return Deferred.await(info.done)
        }
        if (info.settledBy === "release") {
          return Effect.void
        }
        info.settledBy = "release"
        return continuePaused(info.requestId, info.stage, {}, info.responseStatusCode).pipe(
          Effect.ensuring(Effect.sync(() => {
            inFlight.delete(info)
          }))
        )
      },
      { concurrency: "unbounded", discard: true }
    )
  )

  const stopListener: Effect.Effect<void> = Effect.suspend(() => {
    const current = listenerScope
    if (current === undefined) return Effect.void
    listenerScope = undefined
    return Scope.close(current, Exit.void)
  })

  const disableAndDrain: Effect.Effect<void> = Effect.gen(function*() {
    if (!enabled && listenerScope === undefined && inFlight.size === 0) return
    yield* releaseAllInFlight
    if (enabled) {
      enabled = false
      yield* driver.disable
    }
    yield* Effect.yieldNow
    while (inFlight.size > 0) {
      yield* releaseAllInFlight
      yield* Effect.yieldNow
    }
    yield* stopListener
  })

  const reconcileLocked = Effect.fnUntraced(function*(): Effect.fn.Return<void, BrowserError.BrowserError> {
    const entries = allEntries()
    if (entries.length === 0) {
      yield* disableAndDrain
      return
    }

    if (listenerScope === undefined) {
      const childScope = yield* Scope.fork(pageScope)
      const stream = yield* driver.subscribePaused.pipe(
        Scope.provide(childScope),
        Effect.onError(() => Scope.close(childScope, Exit.void))
      )
      yield* Stream.runForEach(
        stream,
        (paused) => Effect.forkIn(handlePaused(paused), childScope, { startImmediately: true }).pipe(Effect.asVoid)
      ).pipe(
        Effect.ignore,
        Effect.forkIn(childScope)
      )
      if (driver.subscribeAdditionalPaused !== undefined) {
        const extraStream = yield* driver.subscribeAdditionalPaused.pipe(
          Scope.provide(childScope),
          Effect.onError(() => Scope.close(childScope, Exit.void))
        )
        yield* Stream.runForEach(
          extraStream,
          (paused) => Effect.forkIn(handlePaused(paused), childScope, { startImmediately: true }).pipe(Effect.asVoid)
        ).pipe(
          Effect.ignore,
          Effect.forkIn(childScope)
        )
      }
      listenerScope = childScope
    }

    yield* driver.sync(entries)
    enabled = true
  })

  const close: Effect.Effect<void> = reconcileSemaphore.withPermit(
    Effect.gen(function*() {
      localEntries.length = 0
      externalEntries = []
      yield* disableAndDrain
    })
  )

  if (externalEntries.length > 0) {
    yield* reconcileSemaphore.withPermit(reconcileLocked())
  }

  yield* Effect.addFinalizer(() => close)

  const removeLocalBatch = (batch: ReadonlyArray<InterceptorEntry>): void => {
    for (const entry of batch) {
      const idx = localEntries.indexOf(entry)
      if (idx !== -1) localEntries.splice(idx, 1)
    }
  }

  const addBatch = <R>(
    acquireEntries: Effect.Effect<ReadonlyArray<InterceptorEntry>, never, R>
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* ensureOpen
        const batch = yield* acquireEntries
        if (batch.length === 0) return batch
        return yield* reconcileSemaphore.withPermit(
          Effect.suspend(() => {
            localEntries.push(...batch)
            return reconcileLocked().pipe(
              Effect.onError(() =>
                Effect.suspend(() => {
                  removeLocalBatch(batch)
                  return allEntries().length === 0 ? stopListener : Effect.void
                })
              ),
              Effect.as(batch)
            )
          })
        )
      }),
      (batch) =>
        batch.length === 0
          ? Effect.void
          : reconcileSemaphore.withPermit(
            Effect.suspend(() => {
              removeLocalBatch(batch)
              return reconcileLocked().pipe(Effect.ignore)
            })
          )
    ).pipe(Effect.asVoid)

  const addRoute = <R>(
    route: Intercept.Route<R>
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R> =>
    addBatch(Effect.suspend(() => makeRouteEntries(nextGroupId++, () => nextId++, route)))

  const syncExternal = (entries: ReadonlyArray<InterceptorEntry>): Effect.Effect<void, BrowserError.BrowserError> =>
    reconcileSemaphore.withPermit(
      Effect.suspend(() => {
        const previous = externalEntries
        externalEntries = entries
        return reconcileLocked().pipe(
          Effect.onError(() =>
            Effect.suspend(() => {
              externalEntries = previous
              return allEntries().length === 0 ? stopListener : Effect.void
            })
          )
        )
      })
    )

  return { addRoute, syncExternal, close }
})

/** @internal */
export interface ContextInterceptorRegistry {
  readonly snapshot: () => {
    readonly version: number
    readonly entries: ReadonlyArray<InterceptorEntry>
  }
  readonly registerPage: (
    initialVersion: number,
    syncPage: (entries: ReadonlyArray<InterceptorEntry>) => Effect.Effect<void, BrowserError.BrowserError>,
    commit: () => boolean
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly addRoute: <R = never>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>
}

/** @internal */
export const makeContextInterceptorRegistry = Effect.fnUntraced(function*(options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly getPages: () => ReadonlyArray<{
    readonly syncInterceptors: (
      entries: ReadonlyArray<InterceptorEntry>
    ) => Effect.Effect<void, BrowserError.BrowserError>
  }>
}): Effect.fn.Return<ContextInterceptorRegistry> {
  const entries: Array<InterceptorEntry> = []
  let version = 0
  let nextId = 1
  let nextGroupId = 1
  const semaphore = yield* Semaphore.make(1)

  const syncAllPages = (
    desired: ReadonlyArray<InterceptorEntry>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.forEach(
      options.getPages(),
      (handle) => handle.syncInterceptors(desired),
      { concurrency: "unbounded", discard: true }
    )

  const removeBatch = (batch: ReadonlyArray<InterceptorEntry>): void => {
    let changed = false
    for (const entry of batch) {
      const idx = entries.indexOf(entry)
      if (idx !== -1) {
        entries.splice(idx, 1)
        changed = true
      }
    }
    if (changed) version += 1
  }

  const addRoute = <R = never>(
    route: Intercept.Route<R>
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const batch = yield* makeRouteEntries(nextGroupId++, () => nextId++, route)
        if (batch.length === 0) return batch
        return yield* semaphore.withPermit(
          Effect.gen(function*() {
            // Sync before publishing so concurrent page snapshots never see an uncommitted route.
            yield* syncAllPages([...entries, ...batch]).pipe(
              Effect.onError(() => syncAllPages([...entries]).pipe(Effect.ignore))
            )
            entries.push(...batch)
            version += 1
            return batch
          })
        )
      }),
      (batch) =>
        batch.length === 0
          ? Effect.void
          : semaphore.withPermit(
            Effect.gen(function*() {
              removeBatch(batch)
              yield* syncAllPages([...entries]).pipe(Effect.ignore)
            })
          )
    ).pipe(Effect.asVoid)

  const registerPage: ContextInterceptorRegistry["registerPage"] = (initialVersion, syncPage, commit) =>
    semaphore.withPermit(
      Effect.gen(function*() {
        if (!commit()) return
        if (version !== initialVersion) {
          yield* syncPage([...entries])
        }
      })
    )

  return {
    snapshot: () => ({ version, entries: [...entries] }),
    registerPage,
    addRoute
  }
})
