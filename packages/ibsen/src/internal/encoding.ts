import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Headers from "effect/http/Headers"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalErrors from "./errors.ts"

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** @internal */
export const revealSecret = (input: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(input) ? Redacted.value(input) : input

const isHeaderArray = (
  value: string | Redacted.Redacted<string> | ReadonlyArray<string | Redacted.Redacted<string>>
): value is ReadonlyArray<string | Redacted.Redacted<string>> => Array.isArray(value)

/** @internal */
export type HeaderEntry = readonly [name: string, value: string]

/** @internal */
export type RawHeaderEntry = readonly [name: string, value: string | Redacted.Redacted<string>]

/** @internal */
export const rawHeaderEntriesFromInput = (input: Page.HeadersInput): Array<RawHeaderEntry> => {
  const entries: Array<RawHeaderEntry> = []
  if (Symbol.iterator in input) {
    for (const [k, v] of input) {
      entries.push([k.toLowerCase(), v])
    }
    return entries
  }
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (isHeaderArray(v)) {
      for (const item of v) {
        entries.push([lower, item])
      }
    } else {
      entries.push([lower, v])
    }
  }
  return entries
}

/** @internal */
export const mergeRawHeaderEntries = (
  base: ReadonlyArray<RawHeaderEntry>,
  incoming: ReadonlyArray<RawHeaderEntry>
): Array<RawHeaderEntry> => {
  if (incoming.length === 0) return [...base]
  if (base.length === 0) return [...incoming]
  const incomingKeys = new Set(incoming.map(([k]) => k))
  return base.filter(([k]) => !incomingKeys.has(k)).concat(incoming)
}

/** @internal */
export const headerEntriesFromInput = (input: Page.HeadersInput): Array<HeaderEntry> =>
  rawHeaderEntriesFromInput(input).map(([k, v]) => [k, revealSecret(v)])

/** @internal */
export const mergeHeaderEntries = (
  base: ReadonlyArray<HeaderEntry>,
  incoming: ReadonlyArray<HeaderEntry>
): Array<HeaderEntry> => {
  if (incoming.length === 0) return [...base]
  if (base.length === 0) return [...incoming]
  const incomingKeys = new Set(incoming.map(([k]) => k))
  return base.filter(([k]) => !incomingKeys.has(k)).concat(incoming)
}

/** @internal */
export const headersFromInput = (input: Page.HeadersInput): Headers.Headers => {
  if (Symbol.iterator in input) {
    const entries: Array<readonly [string, string]> = []
    for (const [k, v] of input) {
      entries.push([k, revealSecret(v)])
    }
    return Headers.fromInput(entries)
  }
  const record: Record<string, string | ReadonlyArray<string> | undefined> = {}
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue
    record[k] = isHeaderArray(v) ? v.map(revealSecret) : revealSecret(v)
  }
  return Headers.fromInput(record)
}

/** @internal */
export const headersToRecord = (input: Page.HeadersInput): Readonly<Record<string, string>> => ({
  ...headersFromInput(input)
})

/** @internal */
export const headersFromRecord = (record: Readonly<Record<string, unknown>>): Headers.Headers => {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(record)) {
    out[k] = String(v)
  }
  return Headers.fromInput(out)
}

/** @internal */
export const headerRecordFromInput = (
  headers: Page.HeadersInput | undefined
): Readonly<Record<string, string>> | undefined => {
  if (headers === undefined) return undefined
  return headersToRecord(headers)
}

/** @internal */
export const encodeUtf8 = (input: string): Uint8Array => textEncoder.encode(input)

/** @internal */
export const decodeUtf8 = (input: Uint8Array): string => textDecoder.decode(input)

/** @internal */
export const resolveUrl = (targetUrl: string, baseUrl: string | undefined): string => {
  if (baseUrl === undefined) return targetUrl
  try {
    return new URL(targetUrl, baseUrl).toString()
  } catch {
    return targetUrl
  }
}

/** @internal */
export const decodeBase64 = (
  input: string,
  method: string
): Effect.Effect<Uint8Array, BrowserError.BrowserError> =>
  Result.match(Base64.decode(input), {
    onSuccess: Effect.succeed,
    onFailure: (cause) =>
      Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.ProtocolError({
            method,
            description: `Invalid base64 payload: ${cause.message}`,
            cause
          })
        )
      )
  })
