import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as BrowserError from "../BrowserError.ts"
import type * as Locator from "../Locator.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export interface SerializedFilePayload {
  readonly name: string
  readonly mimeType: string
  readonly base64: string
}

/** @internal */
export type NormalizedFileInput =
  | { readonly _tag: "Paths"; readonly paths: ReadonlyArray<string> }
  | { readonly _tag: "Payloads"; readonly payloads: ReadonlyArray<Locator.FilePayload> }

/** @internal */
export type InjectFilePayloadsResult =
  | { readonly status: "ok" }
  | { readonly status: "not-file-input" }
  | { readonly status: "not-multiple" }
  | { readonly status: "unsupported"; readonly description: string }

/** @internal */
export const isFilePayload = (u: unknown): u is Locator.FilePayload =>
  typeof u === "object" &&
  u !== null &&
  "name" in u &&
  typeof (u as { readonly name: unknown }).name === "string" &&
  "buffer" in u &&
  (u as { readonly buffer: unknown }).buffer instanceof Uint8Array &&
  (!("mimeType" in u) ||
    (u as { readonly mimeType?: unknown }).mimeType === undefined ||
    typeof (u as { readonly mimeType?: unknown }).mimeType === "string")

const formatDetail = (detail: string, label?: string | undefined): string =>
  label !== undefined ? `[${label}] ${detail}` : detail

const makeActionabilityFailure = (
  selector: string,
  action: string,
  detail: string,
  label?: string | undefined
): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.ActionabilityError({
      selector,
      action,
      description: formatDetail(detail, label)
    })
  )

/** @internal */
export const normalizeFileInput = (
  input: Locator.FileInput,
  selector: string,
  action: string,
  label?: string | undefined
): Effect.Effect<NormalizedFileInput, BrowserError.BrowserError> => {
  if (typeof input === "string") {
    return Effect.succeed({ _tag: "Paths", paths: [input] })
  }
  if (isFilePayload(input)) {
    return Effect.succeed({ _tag: "Payloads", payloads: [input] })
  }
  if (Array.isArray(input)) {
    if (input.length === 0) {
      return Effect.succeed({ _tag: "Paths", paths: [] })
    }
    let hasString = false
    let hasPayload = false
    for (let i = 0; i < input.length; i++) {
      const item = input[i]
      if (typeof item === "string") {
        hasString = true
      } else if (isFilePayload(item)) {
        hasPayload = true
      } else {
        return Effect.fail(
          makeActionabilityFailure(
            selector,
            action,
            `Invalid file input at index ${i}: expected a file path string or FilePayload`,
            label
          )
        )
      }
      if (hasString && hasPayload) {
        return Effect.fail(
          makeActionabilityFailure(
            selector,
            action,
            "Cannot mix file paths and in-memory FilePayload objects in a single call",
            label
          )
        )
      }
    }
    return hasPayload
      ? Effect.succeed({ _tag: "Payloads", payloads: input as ReadonlyArray<Locator.FilePayload> })
      : Effect.succeed({ _tag: "Paths", paths: input as ReadonlyArray<string> })
  }
  return Effect.fail(
    makeActionabilityFailure(
      selector,
      action,
      "Invalid file input: expected a file path string, FilePayload, or array thereof",
      label
    )
  )
}

/** @internal */
export const countFileInput = (normalized: NormalizedFileInput): number =>
  normalized._tag === "Paths" ? normalized.paths.length : normalized.payloads.length

/** @internal */
export const serializeFilePayloads = (
  payloads: ReadonlyArray<Locator.FilePayload>
): ReadonlyArray<SerializedFilePayload> =>
  payloads.map((payload) => ({
    name: payload.name,
    mimeType: payload.mimeType ?? "",
    base64: Base64.encode(payload.buffer)
  }))

/**
 * Browser-side function for `ElementHandle.evaluate(fn, [fileCount])` that
 * validates the resolved element is an `<input type="file">` (and supports
 * `multiple` when `fileCount > 1`) in the element's own realm.
 *
 * @internal
 */
export const validateFileInputElement = function(
  el: Element,
  fileCount: number
): InjectFilePayloadsResult {
  const win: any = (el && el.ownerDocument && el.ownerDocument.defaultView) || globalThis
  const HTMLInput = win.HTMLInputElement || (globalThis as any).HTMLInputElement
  if (
    typeof HTMLInput !== "function" ||
    !(el instanceof HTMLInput) ||
    String((el as HTMLInputElement).type || "").toLowerCase() !== "file"
  ) {
    return { status: "not-file-input" }
  }
  if (fileCount > 1 && !(el as HTMLInputElement).multiple) {
    return { status: "not-multiple" }
  }
  return { status: "ok" }
}

/**
 * Browser-side function for `ElementHandle.evaluate(fn, [serialized])` where
 * the resolved element is passed as the first argument.
 *
 * Uses `el.ownerDocument?.defaultView ?? globalThis` so `instanceof`,
 * `DataTransfer`, `File`, and `Event` stay in the element's own realm even
 * across same-origin iframes.
 *
 * @internal
 */
export const injectFilePayloadsOnElement = function(
  el: Element,
  payloads: ReadonlyArray<SerializedFilePayload>
): InjectFilePayloadsResult {
  const win: any = (el && el.ownerDocument && el.ownerDocument.defaultView) || globalThis
  const HTMLInput = win.HTMLInputElement || (globalThis as any).HTMLInputElement
  if (
    typeof HTMLInput !== "function" ||
    !(el instanceof HTMLInput) ||
    String((el as HTMLInputElement).type || "").toLowerCase() !== "file"
  ) {
    return { status: "not-file-input" }
  }
  if (payloads.length > 1 && !(el as HTMLInputElement).multiple) {
    return { status: "not-multiple" }
  }
  const DataTransferCtor = win.DataTransfer || (globalThis as any).DataTransfer
  const FileCtor = win.File || (globalThis as any).File
  const EventCtor = win.Event || (globalThis as any).Event
  const Uint8ArrayCtor = win.Uint8Array || (globalThis as any).Uint8Array
  if (typeof DataTransferCtor !== "function" || typeof FileCtor !== "function") {
    return {
      status: "unsupported",
      description: "DataTransfer or File constructor is unavailable in this browsing context"
    }
  }
  const dt = new DataTransferCtor()
  const decode = typeof win.atob === "function" ? win.atob.bind(win) : globalThis.atob
  for (let i = 0; i < payloads.length; i++) {
    const item = payloads[i]
    const bin = decode(item.base64)
    const bytes = new Uint8ArrayCtor(bin.length)
    for (let j = 0; j < bin.length; j++) {
      bytes[j] = bin.charCodeAt(j)
    }
    dt.items.add(new FileCtor([bytes], item.name, { type: item.mimeType || "" }))
  }
  ;(el as HTMLInputElement).files = dt.files
  el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }))
  el.dispatchEvent(new EventCtor("change", { bubbles: true }))
  return { status: "ok" }
}

/**
 * Browser-side function declaration for `Runtime.callFunctionOn` (CDP) and
 * `script.callFunction` (BiDi) where `this` is the target `<input type="file">`.
 *
 * Derived directly from {@link injectFilePayloadsOnElement} so the browser-side
 * `DataTransfer` injection logic has a single source of truth.
 *
 * @internal
 */
export const INJECT_FILE_PAYLOADS_DECLARATION: string = InternalJs.wrapFunctionDeclaration(
  injectFilePayloadsOnElement,
  "this, ...args"
)

/** @internal */
export const interpretInjectResult = (
  result: unknown,
  selector: string,
  action: string,
  label?: string | undefined
): Effect.Effect<void, BrowserError.BrowserError> => {
  if (typeof result !== "object" || result === null || !("status" in result)) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: formatDetail(
            `Unexpected file payload injection result for ${action}: expected object with "status" property, got ${
              result === null ? "null" : typeof result
            }`,
            label
          )
        })
      )
    )
  }
  const res = result as { readonly status: unknown; readonly description?: unknown }
  switch (res.status) {
    case "ok":
      return Effect.void
    case "not-file-input":
      return Effect.fail(makeActionabilityFailure(selector, action, "Element is not a file <input>", label))
    case "not-multiple":
      return Effect.fail(
        makeActionabilityFailure(selector, action, "Non-multiple file input can only accept a single file", label)
      )
    case "unsupported":
      return Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: action,
            description: typeof res.description === "string"
              ? res.description
              : "DataTransfer or File constructor is unavailable in this browsing context"
          })
        )
      )
    default:
      return Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.EvaluationError({
            text: formatDetail(
              `Unexpected file payload injection result status for ${action}: ${String(res.status)}`,
              label
            )
          })
        )
      )
  }
}

/** @internal */
export const isRootDirectory = (path: string): boolean =>
  /^[\\/]+$/.test(path) ||
  /^[A-Za-z]:[\\/]+$/.test(path) ||
  /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]*$/.test(path)

/** @internal */
export const getParentDirectory = (filePath: string): string | undefined => {
  if (filePath.length === 0 || isRootDirectory(filePath)) return undefined
  const trimmed = filePath.replace(/[\\/]+$/, "")
  if (trimmed.length === 0 || /^[A-Za-z]:$/.test(trimmed)) return undefined
  const lastFwd = trimmed.lastIndexOf("/")
  const lastBack = trimmed.lastIndexOf("\\")
  const idx = Math.max(lastFwd, lastBack)
  if (idx === -1) return undefined
  if (idx === 0) return trimmed[0]
  const parent = trimmed.slice(0, idx)
  if (/^[A-Za-z]:$/.test(parent)) {
    return `${parent}${trimmed[idx]}`
  }
  return parent
}

/** @internal */
export const joinPath = (dir: string, segment: string): string => {
  if (dir.length === 0) return segment
  if (segment.length === 0) return dir
  const cleanSegment = segment.replace(/^[\\/]+/, "")
  if (cleanSegment.length === 0) return dir
  const lastFwd = dir.lastIndexOf("/")
  const lastBack = dir.lastIndexOf("\\")
  const sep = lastBack > lastFwd || /^[A-Za-z]:$/.test(dir) ? "\\" : "/"
  if (isRootDirectory(dir)) {
    return dir.endsWith("/") || dir.endsWith("\\") ? `${dir}${cleanSegment}` : `${dir}${sep}${cleanSegment}`
  }
  const trimmedDir = dir.replace(/[\\/]+$/, "")
  if (trimmedDir.length === 0) {
    return `${sep}${cleanSegment}`
  }
  return `${trimmedDir}${sep}${cleanSegment}`
}
