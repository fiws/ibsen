import type {
  createTinyBrowser as CreateTinyBrowserFn,
  FetchOutcome,
  FetchRequest,
  TinyBrowser as WasmTinyBrowser,
  Transport,
  WebDriverAdapter
} from "@tinybrowser/wasm"
import type { createBrowserWasi as CreateBrowserWasiFn } from "@tinybrowser/wasm/browser"
import type { instantiate as InstantiateFn } from "@tinybrowser/wasm/instantiate"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import * as TinyBrowser from "kurogo/TinyBrowser"
import { SANDBOX_APPS } from "./sandboxApps.ts"

export interface BidiWireEntry {
  readonly id: number
  readonly direction: "out" | "in" | "event"
  readonly method: string
  readonly rpcId: number | null
  readonly preview: string
  readonly isError: boolean
}

export interface NetworkLogEntry {
  readonly id: string
  readonly method: string
  readonly url: string
  readonly state: "held" | "mocked" | "blocked" | "passthrough"
  readonly statusCode: number | null
  readonly responsePreview: string | null
}

export interface HighlightState {
  readonly rects: ReadonlyArray<
    { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  >
  readonly label: string
  readonly kind: "action" | "assert" | "error"
  readonly clickPoint: { readonly x: number; readonly y: number } | null
}

export interface StepLogEntry {
  readonly id: number
  readonly kind: "action" | "assert" | "eval" | "dialog" | "network" | "bidi" | "error"
  readonly label: string
  readonly detail: string | null
  readonly status: "running" | "passed" | "failed"
  readonly durationMs: number | null
  readonly line: number | null
}

export type DemoEvent =
  | { readonly _tag: "EngineStatus"; readonly status: "loading" | "ready" }
  | { readonly _tag: "StepStarted"; readonly entry: StepLogEntry }
  | {
    readonly _tag: "StepFinished"
    readonly id: number
    readonly status: "passed" | "failed"
    readonly durationMs: number
    readonly detail?: string | null
  }
  | { readonly _tag: "Highlight"; readonly highlight: HighlightState | null }
  | { readonly _tag: "Screenshot"; readonly dataUrl: string }
  | { readonly _tag: "NetworkUpdated"; readonly entry: NetworkLogEntry }
  | { readonly _tag: "BidiFrame"; readonly entry: BidiWireEntry }
  | { readonly _tag: "ConsoleLogged"; readonly text: string }
  | { readonly _tag: "WaitingForStep"; readonly nextLabel: string; readonly line: number | null }

export const DEMO_VIEWPORT = { width: 540, height: 380 } as const

const WASM_FILES = ["tinybrowser.core.wasm", "tinybrowser.core2.wasm", "tinybrowser.core3.wasm"] as const
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg=="
const TINY_PNG = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0))
const encoder = new TextEncoder()

const okReply = (status: number, contentType: string, body: string | Uint8Array): FetchOutcome => ({
  tag: "ok",
  val: {
    status,
    http2: false,
    headers: [{ name: "content-type", value: contentType }],
    body: typeof body === "string" ? encoder.encode(body) : body
  }
})

const themedHtml = (html: string, theme: "light" | "dark"): string =>
  html.replace("<html lang=\"en\">", `<html lang="en" data-theme="${theme}">`)

export const createVirtualTransport = (getTheme: () => "light" | "dark"): Transport => ({
  async exchange(request: FetchRequest): Promise<FetchOutcome> {
    let pathname = request.url
    try {
      pathname = new URL(request.url).pathname
    } catch {
      // keep raw string
    }
    switch (pathname) {
      case "/":
      case "/shop":
        return okReply(200, "text/html; charset=utf-8", themedHtml(SANDBOX_APPS.shop.html, getTheme()))
      case "/tasks":
        return okReply(200, "text/html; charset=utf-8", themedHtml(SANDBOX_APPS.tasks.html, getTheme()))
      case "/api/items":
        return okReply(
          200,
          "application/json",
          JSON.stringify({ items: ["Effect Core Handbook", "Kurogo Field Guide", "Typed Streams Mug"] })
        )
      case "/api/orders":
        return okReply(200, "application/json", JSON.stringify({ orderId: "ord_live_42" }))
      case "/assets/banner.png":
        return okReply(200, "image/png", TINY_PNG)
      default:
        return okReply(404, "text/plain", `Not found: ${pathname}`)
    }
  }
})

const truncateJson = (value: unknown, maxLen = 140): string => {
  try {
    const raw = JSON.stringify(value) ?? ""
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw
  } catch {
    return String(value)
  }
}

const decodeBidiBody = (body: { readonly type?: string; readonly value?: string } | undefined): string => {
  if (!body?.value) return "(empty)"
  if (body.type === "base64") {
    try {
      return atob(body.value)
    } catch {
      return body.value
    }
  }
  return body.value
}

export const createBidiWebSocketLayer = (
  adapter: WebDriverAdapter,
  onEvent?: (event: DemoEvent) => void
): Layer.Layer<Socket.WebSocketConstructor> => {
  let wireSeq = 0
  const methodById = new Map<number, string>()
  const pendingNet = new Map<string, NetworkLogEntry>()

  const emitBidi = (
    direction: BidiWireEntry["direction"],
    method: string,
    rpcId: number | null,
    preview: string,
    isError = false
  ) => {
    if (!onEvent || method === "browsingContext.captureScreenshot") return
    onEvent({ _tag: "BidiFrame", entry: { id: ++wireSeq, direction, method, rpcId, preview, isError } })
  }

  const updateNet = (reqId: string, patch: Partial<NetworkLogEntry>) => {
    if (!onEvent) return
    const existing = pendingNet.get(reqId)
    if (!existing) return
    const updated: NetworkLogEntry = { ...existing, ...patch }
    pendingNet.set(reqId, updated)
    onEvent({ _tag: "NetworkUpdated", entry: updated })
  }

  const inspectMessage = (text: string, inbound: boolean) => {
    if (!onEvent) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    const id = typeof msg.id === "number" ? msg.id : null
    const method = typeof msg.method === "string" ? msg.method : null
    const params = (msg.params ?? {}) as Record<string, unknown>

    if (!inbound && id !== null && method) {
      methodById.set(id, method)
      const reqId = String(params.request ?? "")
      if (method === "network.provideResponse") {
        updateNet(reqId, {
          state: "mocked",
          statusCode: typeof params.statusCode === "number" ? params.statusCode : 200,
          responsePreview: decodeBidiBody(params.body as { type?: string; value?: string } | undefined)
        })
      } else if (method === "network.failRequest") {
        updateNet(reqId, { state: "blocked", statusCode: null, responsePreview: "Aborted via network.failRequest" })
      }
      emitBidi("out", method, id, truncateJson(params))
      return
    }

    if (inbound && msg.type === "event" && method) {
      const req = params.request as { request?: string; url?: string; method?: string } | undefined
      if (method === "network.beforeRequestSent" && req?.request && req.url && /\/(api|assets)\//.test(req.url)) {
        const held = Boolean(params.isBlocked)
        const entry: NetworkLogEntry = {
          id: req.request,
          method: (req.method ?? "GET").toUpperCase(),
          url: req.url,
          state: held ? "held" : "passthrough",
          statusCode: null,
          responsePreview: held ? "Intercepted (paused in BiDi)" : null
        }
        pendingNet.set(req.request, entry)
        onEvent({ _tag: "NetworkUpdated", entry })
      } else if (method === "network.responseCompleted" && req?.request) {
        const status = (params.response as { status?: number } | undefined)?.status ?? 200
        if (pendingNet.get(req.request)?.state === "passthrough") {
          updateNet(req.request, { statusCode: status, responsePreview: `HTTP ${status}` })
        }
      }
      emitBidi("event", method, null, truncateJson(params))
      return
    }

    if (inbound && (msg.type === "success" || msg.type === "error") && id !== null) {
      const resolvedMethod = methodById.get(id) ?? `#${id}`
      methodById.delete(id)
      const isError = msg.type === "error"
      const preview = isError
        ? `${String(msg.error ?? "error")}: ${String(msg.message ?? "")}`
        : truncateJson(msg.result ?? {})
      emitBidi("in", resolvedMethod, id, preview, isError)
    }
  }

  return Layer.succeed(Socket.WebSocketConstructor, () => {
    const connId = adapter.openBidi()
    let closed = false
    let pumping = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const listeners: Array<{
      readonly type: "open" | "message" | "error" | "close"
      readonly listener: (event: Socket.WebSocketEvent) => void
    }> = []

    const dispatch = (type: "open" | "message" | "error" | "close", event: Socket.WebSocketEvent) => {
      for (const entry of listeners.slice()) {
        if (entry.type === type) entry.listener(event)
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      unsubscribeWake()
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      try {
        adapter.closeBidi(connId)
      } catch {
        // already disposed
      }
    }

    const pump = () => {
      if (closed || pumping) return
      pumping = true
      try {
        adapter.step()
        for (const msg of adapter.takeOutbound()) {
          if (msg.tag === "bidi" && msg.connectionId === connId) {
            inspectMessage(msg.text, true)
            const text = msg.text
            queueMicrotask(() => {
              if (!closed) dispatch("message", { data: text })
            })
          } else if (msg.tag === "bidi-close" && msg.connectionId === connId) {
            cleanup()
            dispatch("close", { code: 1000, reason: "" })
            return
          }
        }
      } finally {
        pumping = false
      }
      if (!closed) {
        if (timer !== null) clearTimeout(timer)
        const delay = adapter.nextDeadline()
        timer = delay !== null ? setTimeout(pump, Math.max(0, Math.min(delay, 250))) : null
      }
    }

    const unsubscribeWake = adapter.onWake(() => queueMicrotask(pump))

    const ws: Socket.WebSocketLike & { readyState: number } = {
      readyState: 0,
      addEventListener(type, listener) {
        listeners.push({ type, listener })
        if (type === "open" && ws.readyState === 0) {
          ws.readyState = 1
          queueMicrotask(() => {
            if (!closed) dispatch("open", { type: "open" })
          })
        }
      },
      removeEventListener(type, listener) {
        const idx = listeners.findIndex((e) => e.type === type && e.listener === listener)
        if (idx !== -1) listeners.splice(idx, 1)
      },
      send(data) {
        if (closed) return
        const text = typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array)
        inspectMessage(text, false)
        adapter.handleBidi(connId, text)
        pump()
      },
      close() {
        cleanup()
        ws.readyState = 3
        dispatch("close", { code: 1000, reason: "" })
      }
    }

    return ws
  })
}

export const uint8ArrayToPngDataUrl = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:image/png;base64,${btoa(binary)}`
}

interface CachedWasmModules {
  readonly instantiate: typeof InstantiateFn
  readonly createTinyBrowser: typeof CreateTinyBrowserFn
  readonly createBrowserWasi: typeof CreateBrowserWasiFn
  readonly compiledModules: Map<string, WebAssembly.Module>
}

let cachedBrowserWasm: Promise<CachedWasmModules> | null = null

const loadBrowserWasm = (): Promise<CachedWasmModules> => {
  if (cachedBrowserWasm) return cachedBrowserWasm
  cachedBrowserWasm = (async () => {
    const [{ createTinyBrowser }, { instantiate }, { createBrowserModuleLoader, createBrowserWasi }] = await Promise
      .all([
        import("@tinybrowser/wasm"),
        import("@tinybrowser/wasm/instantiate"),
        import("@tinybrowser/wasm/browser")
      ])
    const baseUrl = new URL(`${import.meta.env.BASE_URL}wasm/`, window.location.href)
    const loader = createBrowserModuleLoader({ baseUrl, fetch: window.fetch.bind(window) })
    const compiledModules = new Map(
      await Promise.all(WASM_FILES.map(async (name) => [name, await loader(name)] as const))
    )
    return { instantiate, createTinyBrowser, createBrowserWasi, compiledModules }
  })().catch((err) => {
    cachedBrowserWasm = null
    throw err
  })
  return cachedBrowserWasm
}

export const createBrowserTinyBrowserInstance = async (
  getTheme: () => "light" | "dark"
): Promise<WasmTinyBrowser> => {
  const { compiledModules, createBrowserWasi, createTinyBrowser, instantiate } = await loadBrowserWasm()
  return createTinyBrowser({
    instantiate,
    module: async (name) => {
      const mod = compiledModules.get(name)
      if (!mod) throw new Error(`Missing precompiled TinyBrowser WASM module: ${name}`)
      return mod
    },
    wasi: createBrowserWasi(),
    transport: createVirtualTransport(getTheme)
  })
}

export const makeTinyBrowserWasmLayer = (
  wasmBrowser: WasmTinyBrowser,
  onEvent?: (event: DemoEvent) => void
) => {
  const adapter = wasmBrowser.createWebDriverAdapter("ws://tinybrowser.wasm")
  const wsLayer = createBidiWebSocketLayer(adapter, onEvent)
  return {
    layer: TinyBrowser.layerWebSocket("ws://tinybrowser.wasm/session", {
      bidiTimeout: "20 seconds",
      defaultTimeout: "15 seconds"
    }).pipe(Layer.provide(wsLayer)),
    dispose: () => {
      try {
        adapter.dispose()
      } catch {
        // already disposed
      }
    }
  }
}
