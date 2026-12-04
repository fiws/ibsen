import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as BrowserError from "../BrowserError.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export interface PageInitScriptManager {
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly addManagedSource: (source: string) => Effect.Effect<string, BrowserError.BrowserError>
  readonly removeManagedSource: (handleId: string) => Effect.Effect<void>
  readonly setPreambleScript: (
    source: string | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>
}

interface UserScriptEntry {
  readonly key: number
  readonly guardedSource: string
  remoteId: string
}

const wrapIdempotentUserScript = (key: number, source: string): string =>
  `;(() => { const __k = Symbol.for("ibsen/initScript/${key}"); if (globalThis[__k]) return; Object.defineProperty(globalThis, __k, { value: true, configurable: true }); ${source} })();`

/** @internal */
export const makePageInitScriptManager = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly addSource: (source: string) => Effect.Effect<string, BrowserError.BrowserError>
  readonly removeId: (id: string) => Effect.Effect<void>
}): PageInitScriptManager => {
  const semaphore = Semaphore.makeUnsafe(1)
  const userScripts: Array<UserScriptEntry> = []
  let preambleId: string | undefined = undefined
  let nextKey = 1

  const addInitScript = <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const rawSource = yield* InternalJs.formatInitScriptSource(fn, args)
        return yield* semaphore.withPermits(1)(
          Effect.gen(function*() {
            const key = nextKey++
            const guardedSource = wrapIdempotentUserScript(key, rawSource)
            const remoteId = yield* options.addSource(guardedSource)
            const entry: UserScriptEntry = { key, guardedSource, remoteId }
            userScripts.push(entry)
            return entry
          })
        )
      }),
      (entry) =>
        semaphore.withPermits(1)(
          Effect.suspend(() => {
            const idx = userScripts.indexOf(entry)
            if (idx !== -1) {
              userScripts.splice(idx, 1)
            }
            return options.removeId(entry.remoteId)
          })
        )
    ).pipe(Effect.asVoid)

  const setPreambleScript = (
    source: string | undefined
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    semaphore.withPermits(1)(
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

          // Re-register any active page-level user init scripts AFTER the new preamble so
          // reloads/navigations always execute the clock preamble before user init scripts.
          const newUserRemoteIds: Array<readonly [UserScriptEntry, string]> = []
          if (userScripts.length > 0) {
            yield* Effect.forEach(
              userScripts,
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

          // Commit atomically and remove previous remote IDs uninterruptibly.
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

  const addManagedSource = (rawSource: string): Effect.Effect<string, BrowserError.BrowserError> =>
    semaphore.withPermits(1)(
      Effect.gen(function*() {
        const key = nextKey++
        const guardedSource = wrapIdempotentUserScript(key, rawSource)
        const remoteId = yield* options.addSource(guardedSource)
        const entry: UserScriptEntry = { key, guardedSource, remoteId }
        userScripts.push(entry)
        return String(key)
      })
    )

  const removeManagedSource = (handleId: string): Effect.Effect<void> =>
    semaphore.withPermits(1)(
      Effect.suspend(() => {
        const key = Number(handleId)
        const idx = userScripts.findIndex((entry) => entry.key === key)
        if (idx === -1) return Effect.void
        const [entry] = userScripts.splice(idx, 1)
        return options.removeId(entry.remoteId)
      })
    )

  return {
    addInitScript,
    addManagedSource,
    removeManagedSource,
    setPreambleScript
  }
}
