import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as TxRef from "effect/TxRef"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalLifecycle from "./lifecycle.ts"

const isFatalStorageError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "TransportError" ||
  (error.reason._tag === "ClosedError" &&
    (error.reason.target === "browser" || error.reason.target === "context"))

const fallbackOnNonFatal =
  <A>(fallback: A) =>
  <B, R>(self: Effect.Effect<B, BrowserError.BrowserError, R>): Effect.Effect<A | B, BrowserError.BrowserError, R> =>
    Effect.catch(self, (error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(fallback))

const originFromUrl = (url: string): string | undefined => {
  try {
    const origin = new URL(url).origin
    return origin.length > 0 && origin !== "null" ? origin : undefined
  } catch {
    return undefined
  }
}

const readOriginLocalStorage = (): {
  readonly origin: string
  readonly localStorage: ReadonlyArray<{ readonly name: string; readonly value: string }>
} | null => {
  try {
    const origin = window.location.origin
    if (!origin || origin === "null") return null
    const entries: Array<{ readonly name: string; readonly value: string }> = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const name = window.localStorage.key(i)
      if (name !== null) {
        entries.push({ name, value: window.localStorage.getItem(name) ?? "" })
      }
    }
    return { origin, localStorage: entries }
  } catch {
    return null
  }
}

const writeOriginLocalStorage = (
  targetOrigin: string,
  entries: ReadonlyArray<{ readonly name: string; readonly value: string }>
): boolean => {
  try {
    if (window.location.origin !== targetOrigin) return false
    for (const entry of entries) {
      window.localStorage.setItem(entry.name, entry.value)
    }
    return true
  } catch {
    // Ignore opaque, sandboxed, or storage-restricted origins
    return false
  }
}

const isLocalStorageSnapshot = (
  value: unknown
): value is BrowserContext.OriginStorageState =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly origin?: unknown }).origin === "string" &&
  Array.isArray((value as { readonly localStorage?: unknown }).localStorage)

const toSetCookieInput = (cookie: BrowserContext.Cookie): BrowserContext.SetCookieInput => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain,
  path: cookie.path,
  expires: cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires >= 0
    ? cookie.expires
    : undefined,
  httpOnly: cookie.httpOnly,
  secure: cookie.secure,
  sameSite: cookie.sameSite
})

// Deduplicate valid origins (skipping opaque/malformed entries) and merge localStorage entries
const normalizeOrigins = (
  origins: ReadonlyArray<BrowserContext.OriginStorageState>
): Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>> => {
  const merged = new Map<string, Map<string, string>>()
  for (const item of origins) {
    if (item.localStorage.length === 0) continue
    const origin = originFromUrl(item.origin)
    if (origin === undefined) continue
    let entries = merged.get(origin)
    if (entries === undefined) {
      entries = new Map()
      merged.set(origin, entries)
    }
    for (const entry of item.localStorage) {
      entries.set(entry.name, entry.value)
    }
  }
  const result = new Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>>()
  for (const [origin, entryMap] of merged) {
    result.set(origin, Array.from(entryMap, ([name, value]) => ({ name, value })))
  }
  return result
}

const getSubframeDrivers = (
  pageDriver: InternalDrivers.PageDriver,
  mainFrameId: InternalDrivers.FrameDriver["id"]
): Effect.Effect<ReadonlyArray<InternalDrivers.FrameDriver>, BrowserError.BrowserError> =>
  pageDriver.frames.pipe(
    Effect.map((frames) =>
      frames
        .map(InternalDrivers.getFrameDriver)
        .filter((driver) => driver.id !== mainFrameId)
    ),
    fallbackOnNonFatal<ReadonlyArray<InternalDrivers.FrameDriver>>([])
  )

const readFrameLocalStorage = (
  frameDriver: InternalDrivers.FrameDriver
): Effect.Effect<BrowserContext.OriginStorageState | undefined, BrowserError.BrowserError> =>
  frameDriver.evaluate(readOriginLocalStorage).pipe(
    fallbackOnNonFatal(null),
    Effect.map((result) => {
      if (!isLocalStorageSnapshot(result)) return undefined
      const origin = originFromUrl(result.origin)
      return origin === undefined ? undefined : { origin, localStorage: result.localStorage }
    })
  )

// Collect all candidate open frames per origin, preferring main frames over subframes
const collectLiveFramesByOrigin = (
  pages: ReadonlyArray<Page.Page>,
  targetOrigins: ReadonlyMap<string, unknown>
): Effect.Effect<Map<string, Array<InternalDrivers.FrameDriver>>, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    const byOrigin = new Map<string, Array<InternalDrivers.FrameDriver>>()

    const addCandidateFrame = Effect.fnUntraced(function*(frameDriver: InternalDrivers.FrameDriver) {
      const frameUrl = yield* frameDriver.url.pipe(fallbackOnNonFatal(""))
      const frameOrigin = originFromUrl(frameUrl)
      if (frameOrigin === undefined || !targetOrigins.has(frameOrigin)) return
      let list = byOrigin.get(frameOrigin)
      if (list === undefined) {
        list = []
        byOrigin.set(frameOrigin, list)
      }
      list.push(frameDriver)
    })

    for (const page of pages) {
      const pageDriver = InternalDrivers.getPageDriver(page)
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      yield* addCandidateFrame(mainFrameDriver)
      for (const subframeDriver of yield* getSubframeDrivers(pageDriver, mainFrameDriver.id)) {
        yield* addCandidateFrame(subframeDriver)
      }
    }

    return byOrigin
  })

const tryHydrateLiveFrames = (
  candidates: ReadonlyArray<InternalDrivers.FrameDriver> | undefined,
  origin: string,
  entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
): Effect.Effect<boolean, BrowserError.BrowserError> => {
  if (candidates === undefined) return Effect.succeed(false)
  return Effect.gen(function*() {
    for (const frame of candidates) {
      const hydrated = yield* frame.evaluate(writeOriginLocalStorage, origin, entries).pipe(
        Effect.map((result) => result === true),
        fallbackOnNonFatal(false)
      )
      if (hydrated) return true
    }
    return false
  })
}

/** @internal */
export interface StorageStateController {
  readonly apply: (
    state: BrowserContext.StorageState
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly snapshot: Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError>
  readonly markOriginHydrated: (url: string) => Effect.Effect<void>
}

interface PendingOrigin {
  readonly entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
  readonly scope: Scope.Closeable
  installing: boolean
  hydratedDuringInstall: boolean
}

/** @internal */
export const makeStorageStateController = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly cookies: () => Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>
  readonly setCookies: (
    cookies: ReadonlyArray<BrowserContext.SetCookieInput>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly getPages: () => ReadonlyArray<Page.Page>
}): StorageStateController => {
  const pendingOrigins = new Map<string, PendingOrigin>()
  const inflightRemovals = TxRef.makeUnsafe<ReadonlyMap<string, number>>(new Map())
  const applySemaphore = Semaphore.makeUnsafe(1)

  const adjustInflightRemoval = (origin: string, delta: 1 | -1): Effect.Effect<void> =>
    TxRef.update(inflightRemovals, (prev) => {
      const next = new Map(prev)
      const count = (next.get(origin) ?? 0) + delta
      if (count <= 0) {
        next.delete(origin)
      } else {
        next.set(origin, count)
      }
      return next
    })

  const awaitOriginRemovals = (origin: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      (inflightRemovals.value.get(origin) ?? 0) === 0
        ? Effect.void
        : Effect.tx(
          Effect.flatMap(TxRef.get(inflightRemovals), (counts) =>
            (counts.get(origin) ?? 0) === 0 ? Effect.void : Effect.txRetry)
        )
    )

  const closeOriginScopeTracked = (origin: string, scope: Scope.Closeable): Effect.Effect<void> =>
    Effect.uninterruptible(
      adjustInflightRemoval(origin, 1).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
        Effect.ensuring(adjustInflightRemoval(origin, -1))
      )
    )

  const replacePendingIfCurrent = (
    origin: string,
    expected: PendingOrigin,
    next: PendingOrigin | undefined
  ): void => {
    if (pendingOrigins.get(origin) !== expected) return
    if (next === undefined) {
      pendingOrigins.delete(origin)
    } else {
      pendingOrigins.set(origin, next)
    }
  }

  const markOriginHydrated = (url: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (pendingOrigins.size === 0 && inflightRemovals.value.size === 0) return Effect.void
      const origin = originFromUrl(url)
      if (origin === undefined) return Effect.void
      const entry = pendingOrigins.get(origin)
      if (entry === undefined) {
        return awaitOriginRemovals(origin)
      }
      if (entry.installing) {
        entry.hydratedDuringInstall = true
        return Effect.void
      }
      pendingOrigins.delete(origin)
      return closeOriginScopeTracked(origin, entry.scope)
    })

  // Pre-register the pending record BEFORE addInitScript so a racing navigation
  // during registration sets `hydratedDuringInstall` instead of getting dropped,
  // while restoring `existingPending` if registration fails or is interrupted.
  const installPendingOrigin = (
    callerScope: Scope.Scope,
    origin: string,
    entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const originScope = yield* Scope.fork(callerScope)
        const existingPending = pendingOrigins.get(origin)
        const record: PendingOrigin = {
          entries,
          scope: originScope,
          installing: true,
          hydratedDuringInstall: false
        }
        pendingOrigins.set(origin, record)

        const exit = yield* Effect.exit(
          restore(
            options.addInitScript(writeOriginLocalStorage, origin, entries).pipe(
              Scope.provide(originScope)
            )
          )
        )

        if (Exit.isFailure(exit)) {
          const rollbackTarget = record.hydratedDuringInstall ? undefined : existingPending
          replacePendingIfCurrent(origin, record, rollbackTarget)
          yield* Scope.close(originScope, Exit.void)
          if (existingPending !== undefined && record.hydratedDuringInstall) {
            yield* closeOriginScopeTracked(origin, existingPending.scope)
          }
          return yield* Effect.failCause(exit.cause)
        }

        record.installing = false

        if (record.hydratedDuringInstall) {
          replacePendingIfCurrent(origin, record, undefined)
          yield* closeOriginScopeTracked(origin, originScope)
        } else {
          yield* Scope.addFinalizer(
            originScope,
            Effect.sync(() => replacePendingIfCurrent(origin, record, undefined))
          )
        }

        if (existingPending !== undefined) {
          yield* closeOriginScopeTracked(origin, existingPending.scope)
        }
      })
    )

  const apply = (
    state: BrowserContext.StorageState
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    InternalLifecycle.isolateScope(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const callerScope = yield* Scope.Scope

        if (state.cookies.length > 0) {
          yield* options.setCookies(state.cookies.map(toSetCookieInput))
        }

        const normalizedOrigins = normalizeOrigins(state.origins)
        if (normalizedOrigins.size === 0) return

        yield* applySemaphore.withPermit(
          Effect.gen(function*() {
            const liveFramesByOrigin = yield* collectLiveFramesByOrigin(options.getPages(), normalizedOrigins)

            for (const [origin, entries] of normalizedOrigins) {
              yield* awaitOriginRemovals(origin)

              const hydratedLive = yield* tryHydrateLiveFrames(liveFramesByOrigin.get(origin), origin, entries)
              if (hydratedLive) {
                const existingPending = pendingOrigins.get(origin)
                if (existingPending !== undefined) {
                  pendingOrigins.delete(origin)
                  yield* closeOriginScopeTracked(origin, existingPending.scope)
                }
                continue
              }

              yield* installPendingOrigin(callerScope, origin, entries)
            }
          })
        )
      })
    )

  const snapshot: Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* options.ensureOpen
    const allCookies = yield* options.cookies()
    const originMap = new Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>>()
    const seenMainOrigins = new Set<string>()

    for (const [origin, pending] of pendingOrigins) {
      if (!pending.installing && pending.entries.length > 0) {
        originMap.set(origin, pending.entries)
      }
    }

    const subframes: Array<InternalDrivers.FrameDriver> = []

    // Evaluate main frames first (authoritative for top-level storage, including clears)
    for (const page of options.getPages()) {
      const pageDriver = InternalDrivers.getPageDriver(page)
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      const mainSnapshot = yield* readFrameLocalStorage(mainFrameDriver)
      if (mainSnapshot !== undefined) {
        seenMainOrigins.add(mainSnapshot.origin)
        if (mainSnapshot.localStorage.length > 0) {
          originMap.set(mainSnapshot.origin, mainSnapshot.localStorage)
        } else {
          originMap.delete(mainSnapshot.origin)
        }
      }
      subframes.push(...(yield* getSubframeDrivers(pageDriver, mainFrameDriver.id)))
    }

    // Subframes may contribute non-empty storage for origins not seen on any main frame,
    // but never overwrite or delete a top-level origin's storage (due to third-party storage partitioning).
    for (const frameDriver of subframes) {
      const frameSnapshot = yield* readFrameLocalStorage(frameDriver)
      if (frameSnapshot === undefined || frameSnapshot.localStorage.length === 0) continue
      if (seenMainOrigins.has(frameSnapshot.origin)) continue
      originMap.set(frameSnapshot.origin, frameSnapshot.localStorage)
    }

    return {
      cookies: allCookies,
      origins: Array.from(originMap, ([origin, localStorage]) => ({ origin, localStorage })).sort((a, b) =>
        a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0
      )
    }
  })

  return {
    apply,
    snapshot,
    markOriginHydrated
  }
}
