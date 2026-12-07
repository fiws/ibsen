/**
 * Pure, composable, unbound DOM locators and frame-scoped locator operations.
 *
 * Locators are immutable data descriptions of how to find DOM elements,
 * independent of any live `Page` or `Frame`. Define locators once at module
 * scope, refine and compose them with `Pipeable` combinators (`find`,
 * `inFrame`, `filter`, `and`, `or`, `first`, `last`, `nth`, `describe`), and
 * execute actions, queries, screenshots, and `Schema`-aware evaluation directly
 * through the `Locator` module against the ambient `Frame.Frame` service.
 * Strict reads and actions fail with `BrowserError.StrictModeError` when more
 * than one element matches unless narrowed via `first`, `last`, `nth`, or
 * `filter`.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Equal from "effect/Equal"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type * as BrowserError from "./BrowserError.ts"
import * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalLocator from "./internal/locator.ts"
import * as InternalStepRecorder from "./internal/stepRecorder.ts"

/**
 * Runtime type identifier for {@link Locator} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalLocator.LocatorTypeId

/**
 * Element lifecycle state accepted by {@link waitFor}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type WaitState = "attached" | "detached" | "visible" | "hidden"

/**
 * Mouse button identifier for pointer actions.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type MouseButton = "left" | "right" | "middle"

/**
 * Keyboard modifier key held during pointer actions.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Modifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift"

/**
 * Two-dimensional viewport or element-relative coordinates in CSS pixels.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Point {
  readonly x: number
  readonly y: number
}

/**
 * Element bounding box in CSS pixels relative to the viewport.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BoundingBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * WAI-ARIA role accepted by {@link role}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type AriaRole =
  | "alert"
  | "alertdialog"
  | "application"
  | "article"
  | "banner"
  | "blockquote"
  | "button"
  | "caption"
  | "cell"
  | "checkbox"
  | "code"
  | "columnheader"
  | "combobox"
  | "complementary"
  | "contentinfo"
  | "definition"
  | "deletion"
  | "dialog"
  | "document"
  | "emphasis"
  | "feed"
  | "figure"
  | "form"
  | "generic"
  | "graphics-document"
  | "graphics-object"
  | "graphics-symbol"
  | "grid"
  | "gridcell"
  | "group"
  | "heading"
  | "img"
  | "insertion"
  | "link"
  | "list"
  | "listbox"
  | "listitem"
  | "log"
  | "main"
  | "marquee"
  | "math"
  | "menu"
  | "menubar"
  | "menuitem"
  | "menuitemcheckbox"
  | "menuitemradio"
  | "meter"
  | "navigation"
  | "none"
  | "note"
  | "option"
  | "paragraph"
  | "presentation"
  | "progressbar"
  | "radio"
  | "radiogroup"
  | "region"
  | "row"
  | "rowgroup"
  | "rowheader"
  | "scrollbar"
  | "search"
  | "searchbox"
  | "separator"
  | "slider"
  | "spinbutton"
  | "status"
  | "strong"
  | "subscript"
  | "superscript"
  | "switch"
  | "tab"
  | "table"
  | "tablist"
  | "tabpanel"
  | "term"
  | "textbox"
  | "time"
  | "timer"
  | "toolbar"
  | "tooltip"
  | "tree"
  | "treegrid"
  | "treeitem"
  | (string & {})

/**
 * In-memory file payload accepted by {@link setInputFiles} and
 * `FileChooser.setFiles`.
 *
 * **Details**
 *
 * Useful for uploading dynamically generated content or running against remote
 * browsers without writing temporary files to disk. When `mimeType` is
 * omitted, the browser `File` is constructed with an empty MIME type (`""`).
 *
 * @see {@link FileInput} for all accepted file inputs
 * @see {@link isFilePayload} for narrowing unknown values
 * @see {@link setInputFiles} to upload files directly onto a file input
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FilePayload {
  readonly name: string
  readonly mimeType?: string | undefined
  readonly buffer: Uint8Array
}

/**
 * File input accepted by {@link setInputFiles} and `FileChooser.setFiles`:
 * a local file path, an array of local file paths (or `[]` to clear), an
 * in-memory {@link FilePayload}, or an array of {@link FilePayload} values.
 *
 * **Gotchas**
 *
 * Mixing file paths (`string`) and in-memory {@link FilePayload} objects in a
 * single array is rejected at both compile time and runtime.
 *
 * @see {@link FilePayload} for in-memory file uploads
 * @see {@link setInputFiles} to upload files directly onto a file input
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FileInput =
  | string
  | ReadonlyArray<string>
  | FilePayload
  | ReadonlyArray<FilePayload>

/**
 * Returns whether a value is a {@link FilePayload}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFilePayload = (u: unknown): u is FilePayload => InternalFiles.isFilePayload(u)

/**
 * Pure, immutable, unbound DOM element locator supporting `Pipeable`,
 * `Inspectable`, and structural `Equal`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Locator extends Pipeable.Pipeable, Inspectable.Inspectable, Equal.Equal {
  readonly [TypeId]: typeof TypeId
  readonly selector: string
  readonly description?: string | undefined
}

/**
 * Returns whether a value is a {@link Locator}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isLocator = (u: unknown): u is Locator => Predicate.hasProperty(u, TypeId)

/**
 * Creates a {@link Locator} matching elements by CSS selector.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const css = (selector: string): Locator => InternalLocator.css(selector)

/**
 * Creates a {@link Locator} matching elements by WAI-ARIA role and accessible
 * attributes.
 *
 * **Example** (Defining reusable accessible locators)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 *
 * const searchBox = Locator.role("searchbox", { name: "Search docs" })
 * const submitButton = Locator.role("button", { name: "Search" })
 *
 * const search = Effect.gen(function*() {
 *   yield* Locator.fill(searchBox, "effect")
 *   yield* Locator.click(submitButton)
 * })
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const role = (
  roleName: AriaRole,
  options?: {
    readonly name?: string | RegExp | undefined
    readonly exact?: boolean | undefined
    readonly checked?: boolean | undefined
    readonly disabled?: boolean | undefined
    readonly expanded?: boolean | undefined
    readonly pressed?: boolean | undefined
    readonly selected?: boolean | undefined
    readonly level?: number | undefined
    readonly includeHidden?: boolean | undefined
  } | undefined
): Locator => InternalLocator.role(roleName, options)

/**
 * Creates a {@link Locator} matching elements containing the given text.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const text = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.text(matcher, options)

/**
 * Creates a {@link Locator} matching form controls associated with the given
 * label text or `aria-label`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const label = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.label(matcher, options)

/**
 * Creates a {@link Locator} matching elements by their `placeholder` attribute.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const placeholder = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.placeholder(matcher, options)

/**
 * Creates a {@link Locator} matching elements by their `data-testid` attribute.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testId = (id: string | RegExp): Locator => InternalLocator.testId(id)

/**
 * Narrows a {@link Locator} to descendant elements matching `child` inside
 * elements matched by `self`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const find: {
  (child: Locator): (self: Locator) => Locator
  (self: Locator, child: Locator): Locator
} = Function.dual(2, (self: Locator, child: Locator): Locator => InternalLocator.findLocator(self, child))

/**
 * Scopes a {@link Locator} inside the document of the same-origin `<iframe>`
 * matched by `frame`.
 *
 * **Details**
 *
 * Resolves elements through `iframe.contentDocument` in the parent frame's
 * execution context. Cross-origin out-of-process iframes (OOPIFs) do not expose
 * `contentDocument` and require targeting the child `Frame` via `Frame.within`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inFrame: {
  (frame: Locator): (self: Locator) => Locator
  (self: Locator, frame: Locator): Locator
} = Function.dual(2, (self: Locator, frame: Locator): Locator => InternalLocator.inFrameLocator(self, frame))

/**
 * Filters elements matched by `self` according to nested descendant locators or
 * text predicates.
 *
 * **Example** (Narrowing a specific row before clicking its nested action button)
 *
 * ```ts
 * import { Locator } from "kurogo"
 *
 * const deleteAlice = Locator.role("row").pipe(
 *   Locator.filter({ hasText: "Alice" }),
 *   Locator.find(Locator.role("button", { name: "Delete" })),
 *   Locator.describe("Delete button for Alice")
 * )
 *
 * const program = Locator.click(deleteAlice)
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const filter: {
  (options: {
    readonly has?: Locator | undefined
    readonly hasNot?: Locator | undefined
    readonly hasText?: string | RegExp | undefined
    readonly hasNotText?: string | RegExp | undefined
  }): (self: Locator) => Locator
  (
    self: Locator,
    options: {
      readonly has?: Locator | undefined
      readonly hasNot?: Locator | undefined
      readonly hasText?: string | RegExp | undefined
      readonly hasNotText?: string | RegExp | undefined
    }
  ): Locator
} = Function.dual(
  2,
  (
    self: Locator,
    options: {
      readonly has?: Locator | undefined
      readonly hasNot?: Locator | undefined
      readonly hasText?: string | RegExp | undefined
      readonly hasNotText?: string | RegExp | undefined
    }
  ): Locator => InternalLocator.filterLocator(self, options)
)

/**
 * Intersects two {@link Locator}s, matching only elements matched by both
 * `self` and `other`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const and: {
  (other: Locator): (self: Locator) => Locator
  (self: Locator, other: Locator): Locator
} = Function.dual(2, (self: Locator, other: Locator): Locator => InternalLocator.combineLocator("And", self, other))

/**
 * Unions two {@link Locator}s, matching elements matched by either `self` or
 * `other`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const or: {
  (other: Locator): (self: Locator) => Locator
  (self: Locator, other: Locator): Locator
} = Function.dual(2, (self: Locator, other: Locator): Locator => InternalLocator.combineLocator("Or", self, other))

/**
 * Narrows a {@link Locator} to the zero-based `index`-th matching element.
 * Negative indices count from the end (`-1` selects the last match).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const nth: {
  (index: number): (self: Locator) => Locator
  (self: Locator, index: number): Locator
} = Function.dual(2, (self: Locator, index: number): Locator => InternalLocator.nthLocator(self, index))

/**
 * Narrows a {@link Locator} to the first matching element (`nth(0)`).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const first = (self: Locator): Locator => InternalLocator.nthLocator(self, 0)

/**
 * Narrows a {@link Locator} to the last matching element (`nth(-1)`).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const last = (self: Locator): Locator => InternalLocator.nthLocator(self, -1)

/**
 * Attaches a human-readable diagnostic label to a {@link Locator}.
 *
 * **Details**
 *
 * The label is included in `StrictModeError`, `ActionabilityError`, and
 * `TimeoutError` messages produced when executing the locator, as well as in
 * `toJSON()` output and structural `Equal` / `Hash` checks.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const describe: {
  (label: string): (self: Locator) => Locator
  (self: Locator, label: string): Locator
} = Function.dual(2, (self: Locator, label: string): Locator => InternalLocator.describeLocator(self, label))

const withFrameDriver = <A, E, R = never>(
  f: (driver: InternalDrivers.FrameDriver) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, Frame.Frame | R> =>
  Effect.flatMap(Frame.Frame, (frame) => f(InternalDrivers.getFrameDriver(frame)))

const withRecordedFrameDriver = <A, E, R = never>(
  label: () => string,
  f: (driver: InternalDrivers.FrameDriver) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, Frame.Frame | R> => InternalStepRecorder.withRecord(withFrameDriver(f), label)

// -----------------------------------------------------------------------------
// Queries & waiting
// -----------------------------------------------------------------------------

/**
 * Waits until the element matched by `self` reaches `state` (defaults to
 * `"visible"`) in the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const waitFor: {
  (state?: WaitState | undefined): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (self: Locator, state?: WaitState | undefined): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (self: Locator, state?: WaitState | undefined): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.waitFor ${InternalStepRecorder.formatLocator(self)} (${state ?? "visible"})`,
      (driver) => driver.waitFor(self, state)
    )
)

/**
 * Counts elements currently matched by `self` in the ambient
 * {@link Frame.Frame} without auto-waiting or strict-mode checks.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const count = (self: Locator): Effect.Effect<number, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.count(self))

/**
 * Resolves individual `nth` locators for each element currently matched by
 * `self` in the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const all = (self: Locator): Effect.Effect<ReadonlyArray<Locator>, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.all(self))

/**
 * Checks immediately whether the first element matched by `self` is visible in
 * the ambient {@link Frame.Frame} without auto-waiting or strict-mode checks.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const isVisible = (self: Locator): Effect.Effect<boolean, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.isVisible(self))

/**
 * Checks immediately whether `self` matches no elements or its first match is
 * hidden in the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const isHidden = (self: Locator): Effect.Effect<boolean, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.isHidden(self))

/**
 * Auto-waits for a strict match of `self` and checks whether it is enabled in
 * the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const isEnabled = (self: Locator): Effect.Effect<boolean, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.isEnabled(self))

/**
 * Auto-waits for a strict match of `self` and checks whether it is disabled in
 * the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const isDisabled = (self: Locator): Effect.Effect<boolean, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.isDisabled(self))

/**
 * Auto-waits for a strict match of `self` and checks whether it is checked in
 * the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const isChecked = (self: Locator): Effect.Effect<boolean, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.isChecked(self))

/**
 * Auto-waits for a strict match of `self` and reads its bounding box in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const boundingBox = (
  self: Locator
): Effect.Effect<Option.Option<BoundingBox>, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.boundingBox(self))

/**
 * Auto-waits for a strict match of `self` and reads its `textContent` in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const textContent = (
  self: Locator
): Effect.Effect<Option.Option<string>, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.textContent(self))

/**
 * Auto-waits for a strict match of `self` and reads its `innerText` in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const innerText = (self: Locator): Effect.Effect<string, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.innerText(self))

/**
 * Auto-waits for a strict match of `self` and reads its `innerHTML` in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const innerHTML = (self: Locator): Effect.Effect<string, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.innerHTML(self))

/**
 * Auto-waits for a strict match of `self` and reads its input value in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const inputValue = (self: Locator): Effect.Effect<string, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.inputValue(self))

/**
 * Auto-waits for a strict match of `self` and reads the named HTML attribute in
 * the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const getAttribute: {
  (name: string): (self: Locator) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError, Frame.Frame>
  (self: Locator, name: string): Effect.Effect<Option.Option<string>, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  2,
  (self: Locator, name: string): Effect.Effect<Option.Option<string>, BrowserError.BrowserError, Frame.Frame> =>
    withFrameDriver((driver) => driver.getAttribute(self, name))
)

/**
 * Reads `textContent` immediately for every element matched by `self` in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const allTextContents = (
  self: Locator
): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.allTextContents(self))

/**
 * Reads `innerText` immediately for every element matched by `self` in the
 * ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category queries
 * @since 0.1.0
 */
export const allInnerTexts = (
  self: Locator
): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame> =>
  withFrameDriver((driver) => driver.allInnerTexts(self))

// -----------------------------------------------------------------------------
// Actions
// -----------------------------------------------------------------------------

/**
 * Clicks the strict element matched by `self` in the ambient
 * {@link Frame.Frame} after auto-waiting for visibility and enabledness.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const click: {
  (options?: {
    readonly button?: MouseButton | undefined
    readonly clickCount?: number | undefined
    readonly delay?: Duration.Input | undefined
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: {
      readonly button?: MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: {
      readonly button?: MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.click ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.click(self, options)
    )
)

/**
 * Double-clicks the strict element matched by `self` in the ambient
 * {@link Frame.Frame} after auto-waiting for visibility and enabledness.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const dblclick: {
  (options?: {
    readonly button?: MouseButton | undefined
    readonly delay?: Duration.Input | undefined
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: {
      readonly button?: MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: {
      readonly button?: MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.dblclick ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.dblclick(self, options)
    )
)

/**
 * Hovers the pointer over the strict element matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const hover: {
  (options?: {
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Modifier> | undefined
      readonly position?: Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.hover ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.hover(self, options)
    )
)

/**
 * Focuses the strict element matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const focus = (self: Locator): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
  withRecordedFrameDriver(
    () => `Locator.focus ${InternalStepRecorder.formatLocator(self)}`,
    (driver) => driver.focus(self)
  )

/**
 * Blurs the strict element matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const blur = (self: Locator): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
  withRecordedFrameDriver(
    () => `Locator.blur ${InternalStepRecorder.formatLocator(self)}`,
    (driver) => driver.blur(self)
  )

/**
 * Fills the strict editable element matched by `self` with `value` in the
 * ambient {@link Frame.Frame}.
 *
 * **Example** (Filling credentials with redacted secrets)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { Locator } from "kurogo"
 *
 * const signIn = Effect.gen(function*() {
 *   yield* Locator.fill(Locator.label("Email"), "ada@example.com")
 *   yield* Locator.fill(Locator.label("Password"), Redacted.make("s3cr3t"))
 *   yield* Locator.click(Locator.role("button", { name: "Sign in" }))
 * })
 * ```
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const fill: {
  (
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.fill ${InternalStepRecorder.formatLocator(self)} ${InternalStepRecorder.formatTextValue(value)}`,
      (driver) => driver.fill(self, value, options)
    )
)

/**
 * Clears the strict editable element matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const clear: {
  (options?: { readonly force?: boolean | undefined }): (
    self: Locator
  ) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.clear ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.clear(self, options)
    )
)

/**
 * Focuses the strict element matched by `self` and presses `key` in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const press: {
  (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.press ${InternalStepRecorder.formatLocator(self)} ${JSON.stringify(key)}`,
      (driver) => driver.press(self, key, options)
    )
)

/**
 * Focuses the strict element matched by `self` and types `textValue`
 * sequentially in the ambient {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const pressSequentially: {
  (
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): (self: Locator) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () =>
        `Locator.pressSequentially ${InternalStepRecorder.formatLocator(self)} ${
          InternalStepRecorder.formatTextValue(textValue)
        }`,
      (driver) => driver.pressSequentially(self, textValue, options)
    )
)

/**
 * Ensures the checkbox or radio matched by `self` is checked in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const check: {
  (options?: { readonly force?: boolean | undefined }): (
    self: Locator
  ) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.check ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.check(self, options)
    )
)

/**
 * Ensures the checkbox matched by `self` is unchecked in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const uncheck: {
  (options?: { readonly force?: boolean | undefined }): (
    self: Locator
  ) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.uncheck ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.uncheck(self, options)
    )
)

/**
 * Single `<option>` selector accepted by {@link selectOption}.
 *
 * **Details**
 *
 * Accepts a plain option value string or an object specifying at least one of
 * `value`, `label`, or `index`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type SelectOption =
  | string
  | {
    readonly value: string
    readonly label?: string | undefined
    readonly index?: number | undefined
  }
  | {
    readonly value?: string | undefined
    readonly label: string
    readonly index?: number | undefined
  }
  | {
    readonly value?: string | undefined
    readonly label?: string | undefined
    readonly index: number
  }

type DomElement = typeof globalThis extends { readonly Element: abstract new(...args: Array<any>) => infer E } ? E
  : unknown

/**
 * Selects one or more options on a `<select>` element matched by `self` in the
 * ambient {@link Frame.Frame}.
 *
 * **Example** (Selecting dropdown options by value or label)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 *
 * const choosePlan = Effect.gen(function*() {
 *   yield* Locator.selectOption(Locator.label("Country"), "DE")
 *   yield* Locator.selectOption(Locator.label("Billing cycle"), { label: "Annual" })
 * })
 * ```
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const selectOption: {
  (
    values: SelectOption | ReadonlyArray<SelectOption>
  ): (self: Locator) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    values: SelectOption | ReadonlyArray<SelectOption>
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  2,
  (
    self: Locator,
    values: SelectOption | ReadonlyArray<SelectOption>
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.selectOption ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.selectOption(self, values)
    )
)

/**
 * Sets the selected files on a file `<input>` matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * **Details**
 *
 * Accepts local file paths (`string` or `ReadonlyArray<string>`), an empty
 * array `[]` to clear the input, or in-memory {@link FilePayload} values
 * dispatched via `DataTransfer` without requiring `FileSystem`.
 *
 * **Gotchas**
 *
 * - Passing more than one file to a file `<input>` without the `multiple`
 *   attribute fails with {@link BrowserError.ActionabilityError}.
 * - In-memory {@link FilePayload} uploads dispatch synthetic `input` and
 *   `change` events (`isTrusted: false`).
 * - On CDP, clearing a file `<input>` with an empty array (`[]`) also uses
 *   synthetic `DataTransfer` injection (`input` and `change` events with
 *   `isTrusted: false`).
 *
 * **Example** (Uploading an in-memory file payload to a file input)
 *
 * ```ts
 * import { Locator } from "kurogo"
 *
 * const uploadAvatar = Locator.setInputFiles(Locator.label("Upload CSV"), {
 *   name: "users.csv",
 *   mimeType: "text/csv",
 *   buffer: new TextEncoder().encode("name,role\nAlice,admin\n")
 * })
 * ```
 *
 * @see {@link FileInput} for accepted input shapes
 * @see {@link FilePayload} for in-memory uploads
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const setInputFiles: {
  (files: FileInput): (
    self: Locator
  ) => Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    files: FileInput
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  2,
  (
    self: Locator,
    files: FileInput
  ): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
    withRecordedFrameDriver(
      () => `Locator.setInputFiles ${InternalStepRecorder.formatLocator(self)}`,
      (driver) => driver.setInputFiles(self, files)
    )
)

/**
 * Scrolls the strict element matched by `self` into view in the ambient
 * {@link Frame.Frame}.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const scrollIntoViewIfNeeded = (self: Locator): Effect.Effect<void, BrowserError.BrowserError, Frame.Frame> =>
  withRecordedFrameDriver(
    () => `Locator.scrollIntoViewIfNeeded ${InternalStepRecorder.formatLocator(self)}`,
    (driver) => driver.scrollIntoViewIfNeeded(self)
  )

/**
 * Captures a screenshot of the strict element matched by `self` in the ambient
 * {@link Frame.Frame}.
 *
 * **Details**
 *
 * `quality` applies to lossy formats (`"jpeg"` / `"webp"`) on a `0`–`100`
 * scale. `omitBackground` is backend-dependent and may fail with
 * `UnsupportedError` when unsupported.
 *
 * @stability experimental
 * @category actions
 * @since 0.1.0
 */
export const screenshot: {
  (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly omitBackground?: boolean | undefined
  }): (self: Locator) => Effect.Effect<Uint8Array, BrowserError.BrowserError, Frame.Frame>
  (
    self: Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ): Effect.Effect<Uint8Array, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (
    self: Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ): Effect.Effect<Uint8Array, BrowserError.BrowserError, Frame.Frame> =>
    withFrameDriver((driver) => driver.screenshot(self, options))
)

// -----------------------------------------------------------------------------
// Evaluation
// -----------------------------------------------------------------------------

/**
 * Evaluates a JavaScript function against the strict element matched by `self`
 * in the ambient {@link Frame.Frame}, optionally decoding the JSON result with
 * `Schema.toCodecJson(schema)`.
 *
 * **Details**
 *
 * Supports both data-first (`Locator.evaluate(locator, ...)`) and data-last
 * (`locator.pipe(Locator.evaluate(...))`) forms. Pass a `Schema` before `fn`
 * (including `Schema.Class` constructors) to validate and decode the returned
 * value into `S["Type"]`.
 *
 * **Example** (Reading and decoding computed element metadata)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Locator } from "kurogo"
 *
 * const ButtonMeta = Schema.Struct({
 *   tag: Schema.String,
 *   disabled: Schema.Boolean
 * })
 *
 * const readMeta = Locator.role("button", { name: "Submit" }).pipe(
 *   Locator.evaluate(ButtonMeta, (el) => ({
 *     tag: el.tagName,
 *     disabled: el.hasAttribute("disabled")
 *   }))
 * )
 * ```
 *
 * @stability experimental
 * @category evaluation
 * @since 0.1.0
 */
export const evaluate: {
  <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    schema: S,
    fn: (element: DomElement, ...args: Types.NoInfer<Args>) => unknown,
    ...args: Args
  ): (
    self: Locator
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Frame.Frame | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    fn: (element: DomElement, ...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): (self: Locator) => Effect.Effect<Awaited<R>, BrowserError.BrowserError, Frame.Frame>
  <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    self: Locator,
    schema: S,
    fn: (element: DomElement, ...args: Types.NoInfer<Args>) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Frame.Frame | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    self: Locator,
    fn: (element: DomElement, ...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (self: Locator, ...rest: ReadonlyArray<any>): any => {
    if (Schema.isSchema(rest[0])) {
      const [schema, fn, ...args] = rest
      return withFrameDriver((driver) => driver.evaluateElementSchema(self, schema, fn, ...args))
    }
    const [fn, ...args] = rest
    return withFrameDriver((driver) => driver.evaluateElement(self, fn, ...args))
  }
)

/**
 * Evaluates a JavaScript function against all elements matched by `self` in the
 * ambient {@link Frame.Frame}, optionally decoding the JSON result with
 * `Schema.toCodecJson(schema)`.
 *
 * **Details**
 *
 * Supports both data-first (`Locator.evaluateAll(locator, ...)`) and data-last
 * (`locator.pipe(Locator.evaluateAll(...))`) forms. Pass a `Schema` before `fn`
 * (including `Schema.Class` constructors) to validate and decode the returned
 * value into `S["Type"]`.
 *
 * @stability experimental
 * @category evaluation
 * @since 0.1.0
 */
export const evaluateAll: {
  <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    schema: S,
    fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => unknown,
    ...args: Args
  ): (
    self: Locator
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Frame.Frame | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): (self: Locator) => Effect.Effect<Awaited<R>, BrowserError.BrowserError, Frame.Frame>
  <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    self: Locator,
    schema: S,
    fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, Frame.Frame | S["DecodingServices"]>
  <Args extends ReadonlyArray<unknown>, R>(
    self: Locator,
    fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError, Frame.Frame>
} = Function.dual(
  (args) => isLocator(args[0]),
  (self: Locator, ...rest: ReadonlyArray<any>): any => {
    if (Schema.isSchema(rest[0])) {
      const [schema, fn, ...args] = rest
      return withFrameDriver((driver) => driver.evaluateAllSchema(self, schema, fn, ...args))
    }
    const [fn, ...args] = rest
    return withFrameDriver((driver) => driver.evaluateAll(self, fn, ...args))
  }
)
