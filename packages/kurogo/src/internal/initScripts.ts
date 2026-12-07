import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as BrowserError from "../BrowserError.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export interface ContextInitScript {
  readonly id: number
  readonly source: string
}

/** @internal */
export interface PageInitScriptManager {
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly syncExternal: (
    scripts: ReadonlyArray<ContextInitScript>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly removeAll: Effect.Effect<void>
  readonly setPreambleScript: (
    source: string | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>
}

interface UserScriptEntry {
  readonly guardedSource: string
  remoteId: string
}

const wrapIdempotentUserScript = (key: number, source: string): string =>
  `;(() => { const __k = Symbol.for("kurogo/initScript/${key}"); if (globalThis[__k]) return; Object.defineProperty(globalThis, __k, { value: true, configurable: true }); ${source} })();`

/** @internal */
export const makePageInitScriptManager = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly addSource: (source: string) => Effect.Effect<string, BrowserError.BrowserError>
  readonly removeId: (id: string) => Effect.Effect<void>
}): PageInitScriptManager => {
  const semaphore = Semaphore.makeUnsafe(1)
  const userScripts = new Map<string, UserScriptEntry>()
  let preambleId: string | undefined = undefined
  let nextKey = 1

  const installEntry = (slotKey: string, rawSource: string): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.gen(function*() {
      yield* options.ensureOpen
      const guardedSource = wrapIdempotentUserScript(nextKey++, rawSource)
      const remoteId = yield* options.addSource(guardedSource)
      userScripts.set(slotKey, { guardedSource, remoteId })
    })

  const removeEntry = (slotKey: string): Effect.Effect<void> => {
    const entry = userScripts.get(slotKey)
    if (entry === undefined) return Effect.void
    userScripts.delete(slotKey)
    return options.removeId(entry.remoteId)
  }

  const addInitScript = <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const rawSource = yield* InternalJs.formatInitScriptSource(fn, args)
        return yield* semaphore.withPermit(
          Effect.gen(function*() {
            const slotKey = `p:${nextKey}`
            yield* installEntry(slotKey, rawSource)
            return slotKey
          })
        )
      }),
      (slotKey) => semaphore.withPermit(Effect.suspend(() => removeEntry(slotKey)))
    ).pipe(Effect.asVoid)

  const syncExternal = (
    scripts: ReadonlyArray<ContextInitScript>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    semaphore.withPermit(
      Effect.gen(function*() {
        const desired = new Set(scripts.map((s) => `c:${s.id}`))
        for (const slotKey of Array.from(userScripts.keys())) {
          if (slotKey.startsWith("c:") && !desired.has(slotKey)) {
            yield* removeEntry(slotKey)
          }
        }
        for (const script of scripts) {
          const slotKey = `c:${script.id}`
          if (!userScripts.has(slotKey)) {
            yield* installEntry(slotKey, script.source)
          }
        }
      })
    )

  const removeAll: Effect.Effect<void> = semaphore.withPermit(
    Effect.suspend(() => {
      if (userScripts.size === 0) return Effect.void
      const removed = Array.from(userScripts.values())
      userScripts.clear()
      return Effect.forEach(removed, (entry) => options.removeId(entry.remoteId), {
        concurrency: "unbounded",
        discard: true
      })
    })
  )

  const setPreambleScript = (
    source: string | undefined
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    semaphore.withPermit(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          if (source === undefined) {
            const oldPreamble = preambleId
            preambleId = undefined
            if (oldPreamble !== undefined) {
              yield* options.removeId(oldPreamble)
            }
            return
          }

          yield* options.ensureOpen
          const addedIds: Array<string> = []
          const cleanupAdded = Effect.forEach(addedIds, (id) => options.removeId(id), { discard: true })

          const nextPreambleId = yield* restore(options.addSource(source))
          addedIds.push(nextPreambleId)

          // Re-register active user init scripts AFTER the new preamble so
          // reloads/navigations always execute the clock preamble first.
          const newUserRemoteIds: Array<readonly [UserScriptEntry, string]> = []
          if (userScripts.size > 0) {
            yield* Effect.forEach(
              userScripts.values(),
              (entry) =>
                restore(options.addSource(entry.guardedSource)).pipe(
                  Effect.map((newId) => {
                    addedIds.push(newId)
                    newUserRemoteIds.push([entry, newId])
                  })
                ),
              { concurrency: 1, discard: true }
            ).pipe(Effect.onError(() => cleanupAdded))
          }

          const oldPreamble = preambleId
          const oldUserIds: Array<string> = []
          preambleId = nextPreambleId
          for (const [entry, newId] of newUserRemoteIds) {
            oldUserIds.push(entry.remoteId)
            entry.remoteId = newId
          }

          if (oldPreamble !== undefined) {
            yield* options.removeId(oldPreamble)
          }
          if (oldUserIds.length > 0) {
            yield* Effect.forEach(oldUserIds, (id) => options.removeId(id), { discard: true })
          }
        })
      )
    )

  return { addInitScript, syncExternal, removeAll, setPreambleScript }
}

/** @internal */
export interface ContextInitScriptRegistry {
  readonly snapshot: () => {
    readonly version: number
    readonly entries: ReadonlyArray<ContextInitScript>
  }
  readonly syncPage: (
    initialVersion: number,
    sync: (entries: ReadonlyArray<ContextInitScript>) => Effect.Effect<void, BrowserError.BrowserError>,
    isActive: () => boolean
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
}

/** @internal */
export const makeContextInitScriptRegistry = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly getPages: () => ReadonlyArray<{
    readonly syncInitScripts: (
      entries: ReadonlyArray<ContextInitScript>
    ) => Effect.Effect<void, BrowserError.BrowserError>
  }>
  readonly isPageClosedError?: ((error: BrowserError.BrowserError) => boolean) | undefined
}): ContextInitScriptRegistry => {
  const semaphore = Semaphore.makeUnsafe(1)
  const entries: Array<ContextInitScript> = []
  let version = 0
  let nextId = 1

  const isPageGone = (error: BrowserError.BrowserError): boolean =>
    (error.reason._tag === "ClosedError" && error.reason.target === "page") ||
    options.isPageClosedError?.(error) === true

  const syncPages = (desired: ReadonlyArray<ContextInitScript>): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.forEach(
      options.getPages(),
      (page) =>
        page.syncInitScripts(desired).pipe(
          Effect.catch((error) => isPageGone(error) ? Effect.void : Effect.fail(error))
        ),
      { concurrency: "unbounded", discard: true }
    )

  const addInitScript = <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const source = yield* InternalJs.formatInitScriptSource(fn, args)
        return yield* semaphore.withPermit(
          Effect.gen(function*() {
            const entry: ContextInitScript = { id: nextId++, source }
            // Sync before publishing so concurrent page snapshots never see an uncommitted script.
            yield* syncPages([...entries, entry]).pipe(
              Effect.onError(() => syncPages([...entries]).pipe(Effect.ignore))
            )
            entries.push(entry)
            version += 1
            return entry
          })
        )
      }),
      (entry) =>
        semaphore.withPermit(
          Effect.suspend(() => {
            const idx = entries.indexOf(entry)
            if (idx === -1) return Effect.void
            entries.splice(idx, 1)
            version += 1
            return syncPages([...entries]).pipe(Effect.ignore)
          })
        )
    ).pipe(Effect.asVoid)

  const syncPage: ContextInitScriptRegistry["syncPage"] = (initialVersion, sync, isActive) =>
    semaphore.withPermit(
      Effect.suspend(() => !isActive() || version === initialVersion ? Effect.void : sync([...entries]))
    )

  return {
    snapshot: () => ({ version, entries: [...entries] }),
    syncPage,
    addInitScript
  }
}
