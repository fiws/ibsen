import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalLifecycle from "./lifecycle.ts"

const isFatalStorageError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "TransportError" ||
  (error.reason._tag === "ClosedError" &&
    (error.reason.target === "browser" || error.reason.target === "context"))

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
): value is {
  readonly origin: string
  readonly localStorage: ReadonlyArray<BrowserContext.LocalStorageEntry>
} =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly origin?: unknown }).origin === "string" &&
  Array.isArray((value as { readonly localStorage?: unknown }).localStorage)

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
  const inflightRemovals = new Map<string, Deferred.Deferred<void>>()
  const applySemaphore = Semaphore.makeUnsafe(1)

  const markOriginHydrated = (url: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (pendingOrigins.size === 0 && inflightRemovals.size === 0) return Effect.void
      const origin = originFromUrl(url)
      if (origin === undefined) return Effect.void
      const entry = pendingOrigins.get(origin)
      if (entry === undefined) {
        const inflight = inflightRemovals.get(origin)
        return inflight !== undefined ? Deferred.await(inflight) : Effect.void
      }
      pendingOrigins.delete(origin)
      const done = Deferred.makeUnsafe<void>()
      inflightRemovals.set(origin, done)
      return Effect.uninterruptible(
        Scope.close(entry.scope, Exit.void).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (inflightRemovals.get(origin) === done) {
                inflightRemovals.delete(origin)
              }
              Deferred.doneUnsafe(done, Exit.void)
            })
          )
        )
      )
    })

  const apply = (
    state: BrowserContext.StorageState
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    InternalLifecycle.isolateScope(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const callerScope = yield* Scope.Scope

        if (state.cookies.length > 0) {
          yield* options.setCookies(
            state.cookies.map((cookie) => ({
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
            }))
          )
        }

        // Deduplicate valid origins (skipping opaque/malformed entries) and merge localStorage entries
        const normalizedOrigins = new Map<string, Map<string, string>>()
        for (const item of state.origins) {
          if (item.localStorage.length === 0) continue
          const origin = originFromUrl(item.origin)
          if (origin === undefined) continue
          let map = normalizedOrigins.get(origin)
          if (map === undefined) {
            map = new Map<string, string>()
            normalizedOrigins.set(origin, map)
          }
          for (const entry of item.localStorage) {
            map.set(entry.name, entry.value)
          }
        }

        if (normalizedOrigins.size === 0) return

        yield* applySemaphore.withPermit(
          Effect.gen(function*() {
            // Collect all candidate open frames per origin, preferring main frames over subframes
            const openPages = options.getPages()
            const liveFramesByOrigin = new Map<string, Array<InternalDrivers.FrameDriver>>()
            const addCandidateFrame = Effect.fnUntraced(function*(frameDriver: InternalDrivers.FrameDriver) {
              const frameUrl = yield* frameDriver.url.pipe(
                Effect.catch((error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(""))
              )
              const frameOrigin = originFromUrl(frameUrl)
              if (frameOrigin === undefined || !normalizedOrigins.has(frameOrigin)) return
              let list = liveFramesByOrigin.get(frameOrigin)
              if (list === undefined) {
                list = []
                liveFramesByOrigin.set(frameOrigin, list)
              }
              list.push(frameDriver)
            })

            for (const page of openPages) {
              const pageDriver = InternalDrivers.getPageDriver(page)
              const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
              yield* addCandidateFrame(mainFrameDriver)
              const frames = yield* pageDriver.frames.pipe(
                Effect.catch((error) =>
                  isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed([pageDriver.mainFrame])
                )
              )
              for (const frame of frames) {
                const frameDriver = InternalDrivers.getFrameDriver(frame)
                if (frameDriver.id === mainFrameDriver.id) continue
                yield* addCandidateFrame(frameDriver)
              }
            }

            for (const [origin, entryMap] of normalizedOrigins) {
              const inflight = inflightRemovals.get(origin)
              if (inflight !== undefined) {
                yield* Deferred.await(inflight)
              }

              const entries: ReadonlyArray<BrowserContext.LocalStorageEntry> = Array.from(
                entryMap.entries(),
                ([name, value]) => ({ name, value })
              )

              const candidates = liveFramesByOrigin.get(origin)
              let hydratedLive = false
              if (candidates !== undefined) {
                for (const liveFrame of candidates) {
                  const ok = yield* liveFrame.evaluate(writeOriginLocalStorage, origin, entries).pipe(
                    Effect.map((result) => result === true),
                    Effect.catch((error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(false))
                  )
                  if (ok) {
                    hydratedLive = true
                    break
                  }
                }
              }
              if (hydratedLive) {
                const existingPending = pendingOrigins.get(origin)
                if (existingPending !== undefined) {
                  pendingOrigins.delete(origin)
                  yield* Scope.close(existingPending.scope, Exit.void)
                }
                continue
              }

              // Install the replacement init script BEFORE removing any existing pending script
              // so a failure or interruption preserves the previous pending origin script intact
              // and never leaks originScope in callerScope.
              yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function*() {
                  const originScope = yield* Scope.fork(callerScope)
                  let committed = false
                  yield* Effect.gen(function*() {
                    yield* restore(
                      options.addInitScript(writeOriginLocalStorage, origin, entries).pipe(
                        Scope.provide(originScope)
                      )
                    )
                    const record: PendingOrigin = { entries, scope: originScope }
                    const existingPending = pendingOrigins.get(origin)
                    pendingOrigins.set(origin, record)
                    yield* Scope.addFinalizer(
                      originScope,
                      Effect.sync(() => {
                        if (pendingOrigins.get(origin) === record) {
                          pendingOrigins.delete(origin)
                        }
                      })
                    )
                    committed = true
                    if (existingPending !== undefined) {
                      yield* Scope.close(existingPending.scope, Exit.void)
                    }
                  }).pipe(
                    Effect.onExit((exit) =>
                      !committed && Exit.isFailure(exit) ? Scope.close(originScope, Exit.void) : Effect.void
                    )
                  )
                })
              )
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
      if (pending.entries.length > 0) {
        originMap.set(origin, pending.entries)
      }
    }

    const openPages = options.getPages()
    const subframes: Array<InternalDrivers.FrameDriver> = []

    // Evaluate main frames first (authoritative for top-level storage, including clears)
    for (const page of openPages) {
      const pageDriver = InternalDrivers.getPageDriver(page)
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      const mainResult = yield* mainFrameDriver.evaluate(readOriginLocalStorage).pipe(
        Effect.catch((error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(null))
      )
      if (isLocalStorageSnapshot(mainResult)) {
        const normalized = originFromUrl(mainResult.origin)
        if (normalized !== undefined) {
          seenMainOrigins.add(normalized)
          if (mainResult.localStorage.length > 0) {
            originMap.set(normalized, mainResult.localStorage)
          } else {
            originMap.delete(normalized)
          }
        }
      }
      const frames = yield* pageDriver.frames.pipe(
        Effect.catch((error) =>
          isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed([pageDriver.mainFrame])
        )
      )
      for (const frame of frames) {
        const frameDriver = InternalDrivers.getFrameDriver(frame)
        if (frameDriver.id !== mainFrameDriver.id) {
          subframes.push(frameDriver)
        }
      }
    }

    // Subframes may contribute non-empty storage for origins not seen on any main frame,
    // but never overwrite or delete a top-level origin's storage (due to third-party storage partitioning).
    for (const frameDriver of subframes) {
      const result = yield* frameDriver.evaluate(readOriginLocalStorage).pipe(
        Effect.catch((error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(null))
      )
      if (!isLocalStorageSnapshot(result) || result.localStorage.length === 0) continue
      const normalized = originFromUrl(result.origin)
      if (normalized === undefined || seenMainOrigins.has(normalized)) continue
      originMap.set(normalized, result.localStorage)
    }

    return {
      cookies: allCookies,
      origins: Array.from(originMap.entries(), ([origin, localStorage]) => ({ origin, localStorage })).sort((a, b) =>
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
