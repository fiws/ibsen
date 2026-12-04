/**
 * Intercepted native file chooser handles and race-free upload combinators.
 *
 * Intercepts native OS file picker dialogs triggered by DOM, off-DOM, or iframe
 * `<input type="file">` elements so automation can supply local file paths or
 * in-memory {@link Locator.FilePayload} values without blocking or opening a
 * system dialog.
 *
 * @stability experimental
 * @since 4.1.6
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Browser from "./Browser.ts"
import * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalChannel from "./internal/channel.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalServices from "./internal/services.ts"
import * as InternalStoryRecorder from "./internal/storyRecorder.ts"
import type * as Locator from "./Locator.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link FileChooser} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 4.1.6
 */
export const TypeId = InternalServices.FileChooserTypeId

/**
 * Opaque handle representing an intercepted browser file chooser dialog.
 *
 * **Details**
 *
 * Interact with file choosers through module-level functions in `FileChooser`
 * rather than calling methods on the handle. Inspect `isMultiple`, `page`, and
 * `frame` directly, and populate the underlying `<input type="file">` with
 * {@link setFiles}.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface FileChooser extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly isMultiple: boolean
  readonly page: Page.Page
  readonly frame: Frame.Frame
}

/**
 * Returns whether a value is a {@link FileChooser}.
 *
 * @stability experimental
 * @category guards
 * @since 4.1.6
 */
export const isFileChooser = (u: unknown): u is FileChooser => Predicate.hasProperty(u, TypeId)

/**
 * Sets the selected files on the `<input type="file">` element backing `self`.
 *
 * **Details**
 *
 * Accepts local file paths (`string` or `ReadonlyArray<string>`), an empty
 * array `[]` to clear the input, or in-memory {@link Locator.FilePayload}
 * values without requiring `FileSystem`. Works for DOM, detached off-DOM
 * (`document.createElement("input")`), same-origin iframe, and cross-origin
 * OOPIF inputs.
 *
 * **Gotchas**
 *
 * - Fails with {@link BrowserError.ActionabilityError} if more than one file is
 *   supplied when `self.isMultiple` is `false`, or if file paths and
 *   {@link Locator.FilePayload} objects are mixed in a single array.
 * - Fails with {@link BrowserError.UnsupportedError} if the chooser has no
 *   backing `<input type="file">` element (such as `window.showOpenFilePicker()`).
 *
 * @see {@link withFileChooser} to intercept and populate a file chooser around a trigger
 * @see {@link Locator.setInputFiles} to populate a visible or known file input directly
 *
 * @stability experimental
 * @category actions
 * @since 4.1.6
 */
export const setFiles: {
  (files: Locator.FileInput): (self: FileChooser) => Effect.Effect<void, BrowserError.BrowserError>
  (self: FileChooser, files: Locator.FileInput): Effect.Effect<void, BrowserError.BrowserError>
} = Function.dual(
  2,
  (self: FileChooser, files: Locator.FileInput): Effect.Effect<void, BrowserError.BrowserError> =>
    InternalStoryRecorder.withRecord(
      Effect.flatMap(
        InternalFiles.normalizeFileInput(files, "<fileChooser>", "setFiles"),
        (normalized) => {
          if (!self.isMultiple && InternalFiles.countFileInput(normalized) > 1) {
            return Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.ActionabilityError({
                  selector: "<fileChooser>",
                  action: "setFiles",
                  description: "Non-multiple file chooser can only accept a single file"
                })
              )
            )
          }
          return InternalDrivers.getFileChooserDriver(self).setFiles(normalized)
        }
      ),
      () => "FileChooser.setFiles"
    )
)

/**
 * Eagerly enables file chooser interception on the ambient {@link Page.Page},
 * executes `trigger`, and either supplies `files` directly via {@link setFiles}
 * or invokes `handler` with the intercepted {@link FileChooser}.
 *
 * **When to use**
 *
 * Use when clicking a custom button or dropzone triggers a file picker through
 * a hidden or dynamically created off-DOM `<input type="file">` that cannot be
 * targeted directly with {@link Locator.setInputFiles}.
 *
 * **Details**
 *
 * Supports both data-first and data-last forms. Keeps file chooser interception
 * active across `trigger`, waiting, and `handler` / {@link setFiles} before
 * releasing the subscription cleanly when the combinator exits.
 * `options.timeout` bounds waiting for the file chooser event to open (falling
 * back to ambient {@link Browser.DefaultTimeout}, then the browser's configured
 * `defaultTimeout`).
 *
 * **Gotchas**
 *
 * - `options.timeout` only bounds waiting for the file chooser to open;
 *   operations executed inside `handler` use ambient
 *   {@link Browser.DefaultTimeout} / the browser's configured `defaultTimeout`.
 * - On CDP, cross-origin OOPIF sessions are attached lazily when entering the
 *   iframe (for example via {@link Frame.within} or {@link Frame.children}), so
 *   trigger actions inside an OOPIF should enter the iframe rather than
 *   clicking by raw top-frame coordinates before attachment.
 *
 * **Example** (Uploading an in-memory file via an intercepted chooser)
 *
 * ```ts
 * import { FileChooser, Locator } from "ibsen"
 *
 * const upload = Locator.click(Locator.role("button", { name: "Upload report" })).pipe(
 *   FileChooser.withFileChooser({
 *     name: "report.csv",
 *     mimeType: "text/csv",
 *     buffer: new TextEncoder().encode("id,total\n1,42\n")
 *   })
 * )
 * ```
 *
 * @see {@link setFiles} to populate an intercepted {@link FileChooser} handle
 * @see {@link Page.expectEvent} to wait for `"fileChooser"` events directly
 * @see {@link Locator.setInputFiles} to upload files directly onto a known `<input type="file">`
 *
 * @stability experimental
 * @category combinators
 * @since 4.1.6
 */
export const withFileChooser: {
  (
    files: Locator.FileInput,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<void, E | BrowserError.BrowserError, Page.Page | R>
  <B, E2, R2>(
    handler: (chooser: FileChooser) => Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): <A, E, R>(
    trigger: Effect.Effect<A, E, R>
  ) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2>
  <A, E, R>(
    trigger: Effect.Effect<A, E, R>,
    files: Locator.FileInput,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<void, E | BrowserError.BrowserError, Page.Page | R>
  <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: (chooser: FileChooser) => Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2>
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, B = void, E2 = never, R2 = never>(
    trigger: Effect.Effect<A, E, R>,
    filesOrHandler: Locator.FileInput | ((chooser: FileChooser) => Effect.Effect<B, E2, R2>),
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, Page.Page | R | R2> =>
    InternalStoryRecorder.withRecord(
      Effect.scopedWith((localScope) =>
        Effect.gen(function*() {
          const page = yield* InternalServices.Page
          const pageDriver = InternalDrivers.getPageDriver(page)
          const chooser = yield* InternalChannel.awaitTriggeredStream({
            subscribe: pageDriver.subscribe("fileChooser"),
            trigger,
            closedDescription: "Page closed before file chooser opened",
            waitTimeout: {
              operation: "FileChooser.withFileChooser",
              defaultTimeout: pageDriver.defaultTimeout,
              timeout: options?.timeout
            },
            scope: localScope
          })

          if (typeof filesOrHandler === "function") {
            return yield* filesOrHandler(chooser)
          }
          return (yield* setFiles(chooser, filesOrHandler)) as unknown as B
        })
      ),
      () => "FileChooser.withFileChooser"
    )
)
