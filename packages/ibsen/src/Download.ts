/**
 * File download handles, content readers, destination saving, cancellation, and
 * race-free download combinators.
 *
 * Downloads are captured via {@link withDownload} or {@link Page.expectEvent}
 * (`"download"`). Metadata (`id`, `url`, `suggestedFilename`, `page`) is
 * available immediately when a download begins, while {@link path},
 * {@link failure}, {@link bytes}, {@link text}, {@link stream},
 * {@link saveAs}, and {@link remove} await completion. Pure metadata,
 * {@link path}, {@link failure}, and {@link cancel} do not require
 * `FileSystem.FileSystem`; only local disk helpers ({@link bytes},
 * {@link text}, {@link stream}, {@link saveAs}, {@link remove}) require it.
 *
 * @stability experimental
 * @since 4.1.6
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as Stream from "effect/Stream"
import type * as Browser from "./Browser.ts"
import * as BrowserError from "./BrowserError.ts"
import * as InternalChannel from "./internal/channel.ts"
import * as InternalDownloads from "./internal/downloads.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalEncoding from "./internal/encoding.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalServices from "./internal/services.ts"
import * as InternalStoryRecorder from "./internal/storyRecorder.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Download} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 4.1.6
 */
export const TypeId = InternalServices.DownloadTypeId

/**
 * Backend-assigned string identifier for a {@link Download}.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export type DownloadId = string

/**
 * Opaque handle representing a browser file download.
 *
 * **Details**
 *
 * Interact with downloads through module-level functions in `Download` rather
 * than calling methods on the handle. `id`, `url`, `suggestedFilename`, and
 * `page` are populated immediately when the download begins so predicates in
 * {@link withDownload} and {@link Page.expectEvent} can filter without waiting
 * for completion.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface Download extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly id: DownloadId
  readonly url: string
  readonly suggestedFilename: string
  readonly page: Page.Page
}

/**
 * Returns whether a value is a {@link Download}.
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isDownload = (u: unknown): u is Download => Predicate.hasProperty(u, TypeId)

const awaitOutcome = (
  self: Download,
  operation: string
): Effect.Effect<InternalDrivers.DownloadOutcome, BrowserError.BrowserError> => {
  const driver = InternalDrivers.getDownloadDriver(self)
  return driver.awaitOutcome.pipe(
    InternalErrors.withDefaultTimeout(operation, undefined, driver.defaultTimeout)
  )
}

const outcomeToFailure = (
  self: Download,
  outcome: InternalDrivers.DownloadOutcome
): BrowserError.DownloadError | undefined => {
  switch (outcome._tag) {
    case "Completed":
      return outcome.path === undefined
        ? new BrowserError.DownloadError({
          url: self.url,
          suggestedFilename: self.suggestedFilename,
          status: "failed",
          description: "Download completed without a local file path"
        })
        : undefined
    case "Canceled":
      return new BrowserError.DownloadError({
        url: self.url,
        suggestedFilename: self.suggestedFilename,
        status: "canceled"
      })
    case "Failed":
      return new BrowserError.DownloadError({
        url: self.url,
        suggestedFilename: self.suggestedFilename,
        status: "failed",
        description: outcome.description,
        cause: outcome.cause
      })
  }
}

const mapFsError = (
  self: Download,
  action: string
) =>
(cause: PlatformError.PlatformError): BrowserError.BrowserError =>
  InternalDownloads.downloadError({
    url: self.url,
    suggestedFilename: self.suggestedFilename,
    status: "failed",
    description: `Failed to ${action} downloaded file: ${cause.message}`,
    cause
  })

const cancelIfInProgress = (download: Download): Effect.Effect<void> =>
  Effect.suspend(() => {
    const driver = InternalDrivers.getDownloadDriver(download)
    return driver.isDone() ? Effect.void : driver.cancel.pipe(Effect.ignore)
  })

const resolvePath = (
  self: Download,
  operation: string
): Effect.Effect<string, BrowserError.BrowserError> =>
  Effect.flatMap(awaitOutcome(self, operation), (outcome) => {
    if (outcome._tag === "Completed" && outcome.path !== undefined) {
      return Effect.succeed(outcome.path)
    }
    return Effect.fail(InternalErrors.fromReason(outcomeToFailure(self, outcome)!))
  })

const readBytes = (
  self: Download,
  operation: string
): Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const filePath = yield* resolvePath(self, operation)
    return yield* fs.readFile(filePath).pipe(Effect.mapError(mapFsError(self, "read")))
  })

/**
 * Waits for `self` to finish downloading and returns its local file path.
 *
 * **Details**
 *
 * Honors the ambient {@link Browser.DefaultTimeout} and falls back to the
 * browser's configured `defaultTimeout`. Does not require
 * `FileSystem.FileSystem`.
 *
 * **Gotchas**
 *
 * - Fails with {@link BrowserError.DownloadError} if the download was canceled,
 *   failed, or completed without a local file path.
 * - Fails with {@link BrowserError.ClosedError} if the owning context or
 *   browser closes before the download completes.
 * - Fails with {@link BrowserError.TimeoutError} if the timeout expires before
 *   completion.
 *
 * @see {@link failure} to inspect cancellation or failure as an `Option`
 * @see {@link bytes} to read the downloaded bytes directly
 * @see {@link saveAs} to copy the downloaded file to a permanent location
 *
 * @stability experimental
 * @category getters
 * @since 4.1.6
 */
export const path = (self: Download): Effect.Effect<string, BrowserError.BrowserError> =>
  resolvePath(self, "Download.path")

/**
 * Waits for `self` to finish and returns `Option.none()` on success or
 * `Option.some(DownloadError)` if the download was canceled or failed.
 *
 * **When to use**
 *
 * Use to check whether a download succeeded or was canceled without catching
 * {@link BrowserError.DownloadError} from the error channel.
 *
 * **Details**
 *
 * Fails in the error channel only for {@link BrowserError.TimeoutError} or
 * {@link BrowserError.ClosedError} while waiting for completion.
 *
 * @see {@link path} to resolve the local file path or fail on download error
 *
 * @stability experimental
 * @category getters
 * @since 4.1.6
 */
export const failure = (
  self: Download
): Effect.Effect<Option.Option<BrowserError.DownloadError>, BrowserError.BrowserError> =>
  Effect.map(
    awaitOutcome(self, "Download.failure"),
    (outcome) => Option.fromUndefinedOr(outcomeToFailure(self, outcome))
  )

/**
 * Cancels `self` if it is still in progress.
 *
 * **Details**
 *
 * Idempotent no-op if the download has already completed or been canceled.
 *
 * **Gotchas**
 *
 * Backends without a protocol cancellation command (such as WebDriver BiDi)
 * fail with {@link BrowserError.UnsupportedError} while a download is still
 * active.
 *
 * @see {@link remove} to delete an already-completed downloaded file
 *
 * @stability experimental
 * @category actions
 * @since 4.1.6
 */
export const cancel = (self: Download): Effect.Effect<void, BrowserError.BrowserError> =>
  InternalStoryRecorder.withRecord(
    InternalDrivers.getDownloadDriver(self).cancel,
    () => `Download.cancel(${JSON.stringify(self.suggestedFilename || self.url)})`
  )

/**
 * Waits for `self` to complete and reads the downloaded file into memory as a
 * `Uint8Array`.
 *
 * **Details**
 *
 * File system read failures are wrapped in {@link BrowserError.DownloadError}
 * with the underlying `PlatformError` preserved in `cause`.
 *
 * @see {@link text} to decode the downloaded file as UTF-8 text
 * @see {@link stream} to read large downloads lazily as a `Stream`
 * @see {@link saveAs} to copy the downloaded file to a destination path
 *
 * @stability experimental
 * @category getters
 * @since 4.1.6
 */
export const bytes = (
  self: Download
): Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem> => readBytes(self, "Download.bytes")

/**
 * Waits for `self` to complete and reads the downloaded file as UTF-8 text.
 *
 * @see {@link bytes} to read raw binary bytes
 * @see {@link stream} to stream large downloads lazily
 *
 * @stability experimental
 * @category getters
 * @since 4.1.6
 */
export const text = (
  self: Download
): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.map(readBytes(self, "Download.text"), InternalEncoding.decodeUtf8)

/**
 * Waits for `self` to complete and streams its contents lazily from disk as
 * `Uint8Array` chunks.
 *
 * **When to use**
 *
 * Use when reading large downloads where buffering the entire file with
 * {@link bytes} would consume too much memory.
 *
 * **Details**
 *
 * File system streaming errors are mapped to {@link BrowserError.DownloadError}
 * with the underlying `PlatformError` preserved in `cause`.
 *
 * @see {@link bytes} to buffer the full file into a single `Uint8Array`
 * @see {@link saveAs} to copy the file directly on disk
 *
 * @stability experimental
 * @category getters
 * @since 4.1.6
 */
export const stream = (
  self: Download
): Stream.Stream<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Stream.unwrap(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const filePath = yield* resolvePath(self, "Download.stream")
      return fs.stream(filePath).pipe(Stream.mapError(mapFsError(self, "stream")))
    })
  )

/**
 * Waits for `self` to complete and copies the downloaded file to `destination`,
 * creating missing parent directories automatically.
 *
 * **When to use**
 *
 * Use to persist a download outside the context's temporary downloads directory
 * before the owning `BrowserContext` or `Browser` scope closes.
 *
 * **Details**
 *
 * Supports both data-first (`Download.saveAs(download, destination)`) and
 * data-last (`download.pipe(Download.saveAs(destination))`) forms. File system
 * failures are mapped to {@link BrowserError.DownloadError}.
 *
 * @see {@link path} to inspect the temporary download path directly
 * @see {@link bytes} to read the downloaded bytes into memory
 *
 * @stability experimental
 * @category actions
 * @since 4.1.6
 */
export const saveAs: {
  (
    destination: string
  ): (self: Download) => Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
  (
    self: Download,
    destination: string
  ): Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
} = Function.dual(
  2,
  (
    self: Download,
    destination: string
  ): Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem> =>
    InternalStoryRecorder.withRecord(
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const sourcePath = yield* resolvePath(self, "Download.saveAs")
        const parent = InternalFiles.getParentDirectory(destination)
        if (parent !== undefined && parent !== "." && parent !== ".." && !InternalFiles.isRootDirectory(parent)) {
          yield* fs.makeDirectory(parent, { recursive: true }).pipe(
            Effect.mapError(mapFsError(self, "create parent directory for"))
          )
        }
        yield* fs.copyFile(sourcePath, destination).pipe(Effect.mapError(mapFsError(self, "save")))
      }),
      () => `Download.saveAs(${JSON.stringify(destination)})`
    )
)

/**
 * Waits for `self` to settle and deletes its downloaded file from disk if one
 * was saved.
 *
 * **When to use**
 *
 * Use to reclaim disk space eagerly inside long-lived contexts before the
 * context scope closes and removes its temporary downloads directory.
 *
 * **Details**
 *
 * No-op if the download was canceled, failed, or produced no local file path.
 *
 * @see {@link cancel} to abort an in-progress download
 *
 * @stability experimental
 * @category actions
 * @since 4.1.6
 */
export const remove = (
  self: Download
): Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem> =>
  InternalStoryRecorder.withRecord(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const outcome = yield* awaitOutcome(self, "Download.remove")
      if (outcome._tag === "Completed" && outcome.path !== undefined) {
        yield* fs.remove(outcome.path, { force: true }).pipe(Effect.mapError(mapFsError(self, "remove")))
      }
    }),
    () => `Download.remove(${JSON.stringify(self.suggestedFilename || self.url)})`
  )

/**
 * Eagerly subscribes to `"download"` events on the ambient {@link Page.Page},
 * executes `trigger`, passes the first matching {@link Download} to `handler`,
 * and cancels the download best-effort if it is still in progress when
 * `handler` exits.
 *
 * **When to use**
 *
 * Use to trigger and consume a file download without race conditions between
 * clicking a link or button and observing the browser's download event.
 *
 * **Details**
 *
 * Supports both data-first (`Download.withDownload(trigger, handler, options)`)
 * and data-last (`trigger.pipe(Download.withDownload(handler, options))`)
 * forms. `options.timeout` bounds waiting for the download event to begin
 * (falling back to ambient {@link Browser.DefaultTimeout}, then the browser's
 * configured `defaultTimeout`). If `trigger` fails, times out, or is
 * interrupted, any already-acquired or queued matching in-progress downloads are
 * canceled best-effort without leaking work.
 *
 * **Gotchas**
 *
 * - `options.timeout` only bounds waiting for the download event to begin;
 *   operations executed inside `handler` (such as {@link path}, {@link bytes},
 *   and {@link saveAs}) use ambient {@link Browser.DefaultTimeout} / the
 *   browser's configured `defaultTimeout`.
 * - If `handler` exits (returns, fails, or is interrupted) while the download
 *   is still in progress, `withDownload` cancels it best-effort. To obtain a
 *   {@link Download} handle that outlives the trigger without automatic
 *   cancellation, use {@link Page.expectEvent} with `"download"`.
 *
 * **Example** (Triggering and reading a CSV download)
 *
 * ```ts
 * import { Download, Locator } from "ibsen"
 *
 * const program = Locator.click(Locator.role("button", { name: "Export CSV" })).pipe(
 *   Download.withDownload(
 *     (download) => Download.text(download),
 *     { predicate: (d) => d.suggestedFilename.endsWith(".csv") }
 *   )
 * )
 * ```
 *
 * @see {@link Page.expectEvent} to obtain a download handle that outlives the trigger
 * @see {@link saveAs} to copy the download to a persistent destination
 * @see {@link text} to read the download as UTF-8 text
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const withDownload: {
  <B, E2, R2>(
    handler: (download: Download) => Effect.Effect<B, E2, R2>,
    options?: {
      readonly predicate?: Predicate.Predicate<Download> | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2>
  <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: (download: Download) => Effect.Effect<B, E2, R2>,
    options?: {
      readonly predicate?: Predicate.Predicate<Download> | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: (download: Download) => Effect.Effect<B, E2, R2>,
    options?: {
      readonly predicate?: Predicate.Predicate<Download> | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2> =>
    InternalStoryRecorder.withRecord(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const page = yield* InternalServices.Page
          const pageDriver = InternalDrivers.getPageDriver(page)
          const download = yield* restore(
            InternalChannel.awaitTriggeredQueue({
              subscribeQueue: pageDriver.subscribeDownloadQueue,
              trigger,
              closedDescription: "Page closed before download began",
              operation: "Download.withDownload",
              defaultTimeout: pageDriver.defaultTimeout,
              timeout: options?.timeout,
              predicate: options?.predicate,
              onDiscard: cancelIfInProgress
            })
          )
          return yield* restore(handler(download)).pipe(
            Effect.ensuring(cancelIfInProgress(download))
          )
        })
      ),
      () => "Download.withDownload"
    )
)
