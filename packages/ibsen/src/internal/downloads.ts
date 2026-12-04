import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as BrowserError from "../BrowserError.ts"
import type * as Download from "../Download.ts"
import type * as Page from "../Page.ts"
import type * as InternalDrivers from "./drivers.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalProtos from "./protos.ts"

type DownloadOutcome = InternalDrivers.DownloadOutcome

/** @internal */
export interface DownloadEntry {
  readonly id: Download.DownloadId
  readonly url: string
  readonly suggestedFilename: string
  readonly download: Download.Download
  readonly isDone: () => boolean
  readonly complete: (filePath: string | undefined) => void
  readonly cancel: () => void
  readonly fail: (description?: string | undefined, cause?: unknown) => void
  readonly failClosed: (target: "browser" | "context") => void
}

/** @internal */
export interface DownloadTracker {
  readonly begin: (options: {
    readonly id: Download.DownloadId
    readonly contextKey: string
    readonly url: string
    readonly suggestedFilename: string
    readonly page: Page.Page
    readonly defaultTimeout?: Duration.Duration | undefined
    readonly onCancel: () => Effect.Effect<void, BrowserError.BrowserError>
  }) => DownloadEntry
  readonly get: (id: Download.DownloadId) => DownloadEntry | undefined
  readonly complete: (id: Download.DownloadId, filePath: string | undefined) => void
  readonly cancel: (id: Download.DownloadId) => void
  readonly fail: (id: Download.DownloadId, description?: string | undefined, cause?: unknown) => void
  readonly closeContext: (contextKey: string) => void
  readonly closeBrowser: () => void
}

/** @internal */
export const downloadError = (options: {
  readonly url: string
  readonly suggestedFilename?: string | undefined
  readonly status?: "canceled" | "failed" | undefined
  readonly description?: string | undefined
  readonly cause?: unknown
}): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.DownloadError({
      url: options.url,
      ...(options.suggestedFilename !== undefined ? { suggestedFilename: options.suggestedFilename } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.cause !== undefined ? { cause: options.cause } : {})
    })
  )

const makeDownloadEntry = (options: {
  readonly id: Download.DownloadId
  readonly url: string
  readonly suggestedFilename: string
  readonly page: Page.Page
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly onCancel: () => Effect.Effect<void, BrowserError.BrowserError>
  readonly onSettled?: (() => void) | undefined
}): DownloadEntry => {
  const deferred = Deferred.makeUnsafe<DownloadOutcome, BrowserError.BrowserError>()
  let settled = false

  const settleOutcome = (outcome: DownloadOutcome) => {
    if (settled) return
    settled = true
    Deferred.doneUnsafe(deferred, Exit.succeed(outcome))
    options.onSettled?.()
  }

  const settleError = (error: BrowserError.BrowserError) => {
    if (settled) return
    settled = true
    Deferred.doneUnsafe(deferred, Exit.fail(error))
    options.onSettled?.()
  }

  const driver: InternalDrivers.DownloadDriver = {
    id: options.id,
    url: options.url,
    suggestedFilename: options.suggestedFilename,
    page: options.page,
    defaultTimeout: options.defaultTimeout,
    awaitOutcome: Deferred.await(deferred),
    isDone: () => settled,
    cancel: Effect.suspend(() => {
      if (settled) return Effect.void
      return options.onCancel()
    })
  }

  const download = InternalProtos.makeDownloadHandle(driver)

  return {
    id: options.id,
    url: options.url,
    suggestedFilename: options.suggestedFilename,
    download,
    isDone: () => settled,
    complete: (filePath) => settleOutcome({ _tag: "Completed", path: filePath }),
    cancel: () => settleOutcome({ _tag: "Canceled" }),
    fail: (description, cause) => settleOutcome({ _tag: "Failed", description, cause }),
    failClosed: (target) =>
      settleError(
        InternalErrors.fromReason(
          new BrowserError.ClosedError({
            target,
            description: `Browser ${target} closed before download "${
              options.suggestedFilename || options.url
            }" completed`
          })
        )
      )
  }
}

/** @internal */
export const makeDownloadTracker = (): DownloadTracker => {
  const entries = new Map<Download.DownloadId, DownloadEntry>()
  const byContext = new Map<string, Set<Download.DownloadId>>()

  const untrack = (id: Download.DownloadId, contextKey: string, entry: DownloadEntry) => {
    if (entries.get(id) === entry) {
      entries.delete(id)
      const set = byContext.get(contextKey)
      if (set !== undefined) {
        set.delete(id)
        if (set.size === 0) {
          byContext.delete(contextKey)
        }
      }
    }
  }

  return {
    begin: (options) => {
      let entry!: DownloadEntry
      entry = makeDownloadEntry({
        id: options.id,
        url: options.url,
        suggestedFilename: options.suggestedFilename,
        page: options.page,
        defaultTimeout: options.defaultTimeout,
        onCancel: options.onCancel,
        onSettled: () => untrack(options.id, options.contextKey, entry)
      })
      entries.set(options.id, entry)
      let set = byContext.get(options.contextKey)
      if (set === undefined) {
        set = new Set()
        byContext.set(options.contextKey, set)
      }
      set.add(options.id)
      return entry
    },
    get: (id) => entries.get(id),
    complete: (id, filePath) => {
      entries.get(id)?.complete(filePath)
    },
    cancel: (id) => {
      entries.get(id)?.cancel()
    },
    fail: (id, description, cause) => {
      entries.get(id)?.fail(description, cause)
    },
    closeContext: (contextKey) => {
      const set = byContext.get(contextKey)
      if (set === undefined) return
      const snapshot = Array.from(set)
      for (const id of snapshot) {
        entries.get(id)?.failClosed("context")
      }
    },
    closeBrowser: () => {
      const snapshot = Array.from(entries.values())
      for (const entry of snapshot) {
        entry.failClosed("browser")
      }
    }
  }
}
