import { assert } from "@effect/vitest"
import { ByteSize, Cause, type Duration, Effect, FileSystem, Layer, Option, Queue, Ref, Sink, Stream } from "effect"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import { BrowserError, Chromium, Firefox } from "kurogo"
import { BidiClient, type BidiError, BidiTransport } from "kurogo/bidi"
import { CdpClient, type CdpError, CdpTransport } from "kurogo/cdp"
import { Expect } from "kurogo/testing"
import * as NodeHttp from "node:http"

export interface SentCommand {
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown> | undefined
  readonly sessionId?: string | undefined
}

export interface HeldCdpReply {
  readonly cmd: SentCommand
  readonly respond: (result?: Record<string, unknown>) => void
}

export interface SentBidiCommand {
  readonly id: number
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface HeldBidiReply {
  readonly cmd: SentBidiCommand
  readonly respond: (result?: Record<string, unknown>) => void
}

export interface CdpFrameInfoOptions {
  readonly id: string
  readonly parentId?: string | undefined
  readonly loaderId?: string | undefined
  readonly url?: string | undefined
  readonly name?: string | undefined
  readonly domainAndRegistry?: string | undefined
  readonly securityOrigin?: string | undefined
}

export const makeCdpFrameInfo = (options: CdpFrameInfoOptions): Record<string, unknown> => {
  const url = options.url ?? "about:blank"
  let origin = options.securityOrigin
  if (origin === undefined) {
    try {
      const parsed = new URL(url)
      origin = parsed.origin === "null" ? "://" : parsed.origin
    } catch {
      origin = "://"
    }
  }
  const isSecure = url.startsWith("https://")
  return {
    id: options.id,
    ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
    loaderId: options.loaderId ?? `loader-${options.id}`,
    url,
    ...(options.name !== undefined ? { name: options.name } : {}),
    domainAndRegistry: options.domainAndRegistry ?? "",
    securityOrigin: origin,
    mimeType: "text/html",
    secureContextType: isSecure ? "Secure" : "InsecureScheme",
    crossOriginIsolatedContextType: "NotIsolated",
    gatedAPIFeatures: []
  }
}

export interface CdpFrameTreeNode {
  readonly frame: CdpFrameInfoOptions
  readonly childFrames?: ReadonlyArray<CdpFrameTreeNode> | undefined
}

const buildFrameTreeNode = (node: CdpFrameTreeNode): Record<string, unknown> => ({
  frame: makeCdpFrameInfo(node.frame),
  ...(node.childFrames !== undefined && node.childFrames.length > 0
    ? { childFrames: node.childFrames.map(buildFrameTreeNode) }
    : {})
})

export const makeCdpFrameTree = (
  root: CdpFrameInfoOptions,
  childFrames?: ReadonlyArray<CdpFrameTreeNode> | undefined
): { readonly frameTree: Record<string, unknown> } => ({
  frameTree: buildFrameTreeNode({ frame: root, childFrames })
})

export const makeControllableCdpBrowser = Effect.fnUntraced(function*(
  onCommand?: (
    cmd: SentCommand,
    helpers: {
      readonly pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
      readonly reply: (result: Record<string, unknown>) => void
      readonly error: (error: { readonly code: number; readonly message: string }) => void
      readonly fail: (error: CdpError.CdpError) => void
      readonly hold: () => HeldCdpReply
    }
  ) => boolean | void,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    readonly downloadsPath?: string | undefined
  }
) {
  const incoming = yield* Queue.unbounded<string, Cause.Done | CdpError.CdpError>()
  const sent = yield* Ref.make<ReadonlyArray<SentCommand>>([])
  let nextContext = 1
  let nextTarget = 1
  let nextSession = 1
  let nextScript = 1
  const sessionsByTarget = new Map<string, string>()
  const targetsBySession = new Map<string, string>()

  const pushRaw = (message: unknown) => {
    Queue.offerUnsafe(incoming, typeof message === "string" ? message : JSON.stringify(message))
  }

  const pushEvent = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    pushRaw(sessionId === undefined ? { method, params } : { method, params, sessionId })
  }

  const defaultRespond = (cmd: SentCommand): Record<string, unknown> => {
    switch (cmd.method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Chrome/132.0.0.0",
          revision: "@123456",
          userAgent: "Mozilla/5.0 MockChrome",
          jsVersion: "13.2.0"
        }
      case "Target.createBrowserContext":
        return { browserContextId: `ctx-${nextContext++}` }
      case "Target.createTarget":
        return { targetId: `target-${nextTarget++}` }
      case "Target.attachToTarget": {
        const targetId = String(cmd.params?.targetId ?? "target-0")
        const sessionId = `session-${nextSession++}`
        sessionsByTarget.set(targetId, sessionId)
        targetsBySession.set(sessionId, targetId)
        return { sessionId }
      }
      case "Target.closeTarget":
        return { success: true }
      case "Page.getFrameTree":
        return makeCdpFrameTree({
          id: (cmd.sessionId !== undefined ? targetsBySession.get(cmd.sessionId) : undefined) ??
            `frame-${cmd.sessionId ?? "root"}`,
          loaderId: "loader-init"
        })
      case "Page.addScriptToEvaluateOnNewDocument":
        return { identifier: `script-${nextScript++}` }
      case "Page.captureScreenshot":
        return { data: "iVBORw0KGgo=" }
      case "Page.printToPDF":
        return { data: "JVBERi0xLjQ=" }
      case "Runtime.evaluate":
        if (cmd.params?.expression === "globalThis") {
          return { result: { type: "object", objectId: "global-1" } }
        }
        return { result: { type: "undefined" } }
      case "Storage.getCookies":
        return { cookies: [] }
      default:
        return {}
    }
  }

  const transport = CdpTransport.make({
    send: Effect.fnUntraced(function*(frame: string) {
      const cmd = JSON.parse(frame) as SentCommand
      yield* Ref.update(sent, (all) => [...all, cmd])
      let handled = false
      let failedError: CdpError.CdpError | undefined = undefined
      const reply = (result: Record<string, unknown>) => {
        handled = true
        pushRaw({ id: cmd.id, result, sessionId: cmd.sessionId })
      }
      const error = (err: { readonly code: number; readonly message: string }) => {
        handled = true
        pushRaw({ id: cmd.id, error: err, sessionId: cmd.sessionId })
      }
      const fail = (err: CdpError.CdpError) => {
        handled = true
        failedError = err
      }
      const hold = (): HeldCdpReply => {
        handled = true
        return {
          cmd,
          respond: (result?: Record<string, unknown>) => {
            pushRaw({ id: cmd.id, result: result ?? defaultRespond(cmd), sessionId: cmd.sessionId })
          }
        }
      }
      const customHandled = onCommand?.(cmd, { pushEvent, reply, error, fail, hold })
      if (failedError !== undefined) {
        return yield* Effect.fail(failedError)
      }
      if (!handled && customHandled !== true) {
        pushRaw({ id: cmd.id, result: defaultRespond(cmd), sessionId: cmd.sessionId })
      }
    }),
    messages: Stream.fromQueue(incoming)
  })

  const cdpLayer = CdpClient.layer().pipe(Layer.provide(Layer.succeed(CdpTransport.CdpTransport, transport)))
  const layer = Chromium.layerFromCdp(options).pipe(Layer.provide(cdpLayer))

  return {
    layer,
    cdpLayer,
    transport,
    pushEvent,
    pushRaw,
    failTransport: (error: CdpError.CdpError) => Queue.failCauseUnsafe(incoming, Cause.fail(error)),
    sentCommands: Ref.get(sent),
    sessionForTarget: (targetId: string) => sessionsByTarget.get(targetId)
  }
})

export type MockCdpHandler = (
  cmd: SentCommand,
  pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
) =>
  | { readonly result: Record<string, unknown> }
  | { readonly error: { readonly code: number; readonly message: string } }
  | undefined

export const makeMockBrowser = (
  customHandler?: MockCdpHandler,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    readonly downloadsPath?: string | undefined
  }
) =>
  makeControllableCdpBrowser(
    customHandler === undefined
      ? undefined
      : (cmd, { error, pushEvent, reply }) => {
        const custom = customHandler(cmd, pushEvent)
        if (custom === undefined) return false
        if ("error" in custom) {
          error(custom.error)
        } else {
          reply(custom.result)
        }
        return true
      },
    options
  )

export const makeControllableBidiBrowser = Effect.fnUntraced(function*(
  onCommand?: (
    cmd: SentBidiCommand,
    helpers: {
      readonly pushEvent: (method: string, params: Record<string, unknown>) => void
      readonly reply: (result: Record<string, unknown>) => void
      readonly error: (error: string, message: string, stacktrace?: string | undefined) => void
      readonly fail: (error: BidiError.BidiError) => void
      readonly hold: () => HeldBidiReply
    }
  ) => boolean | void,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    readonly downloadsPath?: string | undefined
  }
) {
  const incoming = yield* Queue.unbounded<string, Cause.Done | BidiError.BidiError>()
  const sent: Array<SentBidiCommand> = []
  let nextUserContext = 1
  let nextContext = 1
  let nextIntercept = 1
  let nextScript = 1

  const pushRaw = (message: unknown) => {
    Queue.offerUnsafe(incoming, typeof message === "string" ? message : JSON.stringify(message))
  }

  const pushEvent = (method: string, params: Record<string, unknown>) => {
    pushRaw({ type: "event", method, params })
  }

  const defaultRespond = (cmd: SentBidiCommand): Record<string, unknown> => {
    switch (cmd.method) {
      case "session.status":
        return { ready: true, message: "" }
      case "session.new":
        return {
          sessionId: "bidi-session-1",
          capabilities: {
            acceptInsecureCerts: false,
            browserName: "firefox",
            browserVersion: "161.0",
            platformName: "linux",
            setWindowRect: true,
            userAgent: "Mozilla/5.0 Firefox/161.0"
          }
        }
      case "session.subscribe":
        return { subscription: "sub-1" }
      case "browser.createUserContext":
        return { userContext: `uc-${nextUserContext++}` }
      case "browsingContext.create":
        return { context: `ctx-${nextContext++}`, userContext: cmd.params.userContext ?? "default" }
      case "browsingContext.getTree":
        return {
          contexts: [{
            children: [],
            clientWindow: "win-1",
            context: String(cmd.params.root ?? "ctx-1"),
            originalOpener: null,
            url: "about:blank",
            userContext: "default"
          }]
        }
      case "browsingContext.navigate":
        return { navigation: "nav-1", url: String(cmd.params.url ?? "about:blank") }
      case "browsingContext.reload":
        return { navigation: "nav-2", url: "https://example.com" }
      case "browsingContext.captureScreenshot":
        return { data: btoa("fake-png") }
      case "browsingContext.print":
        return { data: btoa("%PDF-1.4") }
      case "network.addIntercept":
        return { intercept: `ic-${nextIntercept++}` }
      case "script.addPreloadScript":
        return { script: `ps-${nextScript++}` }
      case "script.callFunction":
        return { type: "success", realm: "realm-1", result: { type: "undefined" } }
      case "storage.getCookies":
        return { cookies: [], partitionKey: {} }
      default:
        return {}
    }
  }

  const transport = BidiTransport.make({
    send: Effect.fnUntraced(function*(frame: string) {
      const cmd = JSON.parse(frame) as SentBidiCommand
      sent.push(cmd)
      let handled = false
      let failedError: BidiError.BidiError | undefined = undefined
      const reply = (result: Record<string, unknown>) => {
        handled = true
        pushRaw({ type: "success", id: cmd.id, result })
      }
      const error = (err: string, message: string, stacktrace?: string | undefined) => {
        handled = true
        pushRaw({ type: "error", id: cmd.id, error: err, message, stacktrace })
      }
      const fail = (err: BidiError.BidiError) => {
        handled = true
        failedError = err
      }
      const hold = (): HeldBidiReply => {
        handled = true
        return {
          cmd,
          respond: (result?: Record<string, unknown>) => {
            pushRaw({ type: "success", id: cmd.id, result: result ?? defaultRespond(cmd) })
          }
        }
      }
      const customHandled = onCommand?.(cmd, { pushEvent, reply, error, fail, hold })
      if (failedError !== undefined) {
        return yield* Effect.fail(failedError)
      }
      if (!handled && customHandled !== true) {
        pushRaw({ type: "success", id: cmd.id, result: defaultRespond(cmd) })
      }
    }),
    messages: Stream.fromQueue(incoming)
  })

  const layer = Firefox.layerFromBidi(options).pipe(
    Layer.provide(BidiClient.layer()),
    Layer.provide(Layer.succeed(BidiTransport.BidiTransport, transport))
  )

  return {
    layer,
    sent,
    sentCommands: Effect.sync((): ReadonlyArray<SentBidiCommand> => sent.slice()),
    pushEvent,
    pushRaw,
    failTransport: (error: BidiError.BidiError) => Queue.failCauseUnsafe(incoming, Cause.fail(error)),
    transport
  }
})

export const makeMockBidiBrowser = (
  handler?: (
    cmd: SentBidiCommand,
    pushEvent: (method: string, params: Record<string, unknown>) => void
  ) =>
    | { readonly result: Record<string, unknown> }
    | { readonly error: string; readonly message: string; readonly stacktrace?: string | undefined }
    | undefined,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    readonly downloadsPath?: string | undefined
  }
) =>
  makeControllableBidiBrowser(
    handler === undefined
      ? undefined
      : (cmd, { error, pushEvent, reply }) => {
        const custom = handler(cmd, pushEvent)
        if (custom === undefined) return false
        if ("error" in custom) {
          error(custom.error, custom.message, custom.stacktrace)
        } else {
          reply(custom.result)
        }
        return true
      },
    options
  )

export const makeMockWebSocketLayer = (
  onSend: (
    data: string,
    helpers: {
      readonly url: string
      readonly sendMessage: (message: unknown) => void
      readonly close: () => void
    }
  ) => void,
  options?: {
    readonly onConnect?: ((url: string) => void) | undefined
  }
): Layer.Layer<Socket.WebSocketConstructor> =>
  Layer.succeed(Socket.WebSocketConstructor, (url) => {
    options?.onConnect?.(url)
    const listeners: Array<{
      readonly type: "open" | "message" | "error" | "close"
      readonly listener: (event: Socket.WebSocketEvent) => void
    }> = []
    const dispatch = (type: "open" | "message" | "error" | "close", event: Socket.WebSocketEvent) => {
      for (const entry of listeners.slice()) {
        if (entry.type === type) entry.listener(event)
      }
    }
    const sendMessage = (message: unknown) => {
      queueMicrotask(() =>
        dispatch("message", { data: typeof message === "string" ? message : JSON.stringify(message) })
      )
    }
    const ws = {
      readyState: 0,
      addEventListener(type, listener) {
        listeners.push({ type, listener })
        if (type === "open" && ws.readyState === 0) {
          ws.readyState = 1
          queueMicrotask(() => dispatch("open", { type: "open" }))
        }
      },
      removeEventListener(type, listener) {
        const idx = listeners.findIndex((e) => e.type === type && e.listener === listener)
        if (idx !== -1) listeners.splice(idx, 1)
      },
      send(data) {
        onSend(String(data), { url, sendMessage, close: () => ws.close() })
      },
      close() {
        ws.readyState = 3
        dispatch("close", { code: 1000, reason: "" })
      }
    } satisfies Socket.WebSocketLike & { readyState: number }
    return ws
  })

export const makeMockChildProcessHandle = (options?: {
  readonly pid?: number | undefined
  readonly exitCode?: number | undefined
  readonly isRunning?: boolean | undefined
  readonly stdout?: Stream.Stream<Uint8Array> | undefined
  readonly stderr?: Stream.Stream<Uint8Array> | undefined
  readonly all?: Stream.Stream<Uint8Array> | undefined
  readonly getInputFd?: ((fd: number) => Sink.Sink<void, Uint8Array>) | undefined
  readonly getOutputFd?: ((fd: number) => Stream.Stream<Uint8Array>) | undefined
}): ChildProcessSpawner.ChildProcessHandle =>
  ({
    pid: ChildProcessSpawner.ProcessId(options?.pid ?? 9001),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(options?.exitCode ?? 0)),
    isRunning: Effect.succeed(options?.isRunning ?? true),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: options?.all ?? options?.stderr ?? Stream.empty,
    getInputFd: options?.getInputFd ?? (() => Sink.drain),
    getOutputFd: options?.getOutputFd ?? (() => Stream.empty)
  }) as unknown as ChildProcessSpawner.ChildProcessHandle

export const expectBrowserReason =
  <Tag extends BrowserError.BrowserErrorReason["_tag"]>(tag: Tag) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.flip(effect), (error) => {
      assert.instanceOf(error, BrowserError.BrowserError)
      assert.isTrue(BrowserError.isBrowserError(error))
      assert.isTrue(BrowserError.isBrowserErrorReason(error.reason))
      assert.strictEqual(error.reason._tag, tag)
      return error.reason as Extract<BrowserError.BrowserErrorReason, { _tag: Tag }>
    })

export const okObj = (value: unknown) => ({ result: { result: { type: "object", value } } })
export const okNum = (value: number) => ({ result: { result: { type: "number", value } } })
export const okStr = (value: string) => ({ result: { result: { type: "string", value } } })

export const probeBody = (decl: string): string => {
  const idx = decl.lastIndexOf("const els = resolve(document, spec);")
  return idx === -1 ? decl : decl.slice(idx)
}

export const expectAssertionError = (u: unknown): Expect.AssertionError => {
  if (!Expect.isAssertionError(u)) {
    return assert.fail(`expected Expect.AssertionError, received: ${String(u)}`)
  }
  return u
}

export const decodeBase64Utf8 = (b64: unknown): string =>
  b64 === undefined ? "" : new TextDecoder().decode(Uint8Array.from(atob(String(b64)), (c) => c.charCodeAt(0)))

export const makeCdpNavigationHandler = (options?: {
  readonly onNavigate?: ((url: string, cmd: SentCommand) => void) | undefined
  readonly emitResponse?: boolean | undefined
  readonly emitFrameNavigated?: boolean | undefined
  readonly handleSetContent?: boolean | undefined
  readonly extra?: MockCdpHandler | undefined
}): MockCdpHandler =>
(cmd, pushEvent) => {
  const handled = options?.extra?.(cmd, pushEvent)
  if (handled !== undefined) return handled
  if (cmd.method === "Page.navigate") {
    const frameId = String(cmd.params?.frameId ?? "target-1")
    const url = String(cmd.params?.url ?? "about:blank")
    options?.onNavigate?.(url, cmd)
    const loaderId = `loader-${cmd.id}`
    queueMicrotask(() => {
      if (options?.emitFrameNavigated !== false) {
        pushEvent(
          "Page.frameNavigated",
          { frame: makeCdpFrameInfo({ id: frameId, loaderId, url, name: "" }) },
          cmd.sessionId
        )
      }
      if (options?.emitResponse === true) {
        pushEvent(
          "Network.responseReceived",
          {
            requestId: `req-${cmd.id}`,
            loaderId,
            timestamp: 1,
            type: "Document",
            frameId,
            response: {
              url,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html" },
              mimeType: "text/html",
              connectionReused: false,
              connectionId: 1,
              encodedDataLength: 64
            }
          },
          cmd.sessionId
        )
      }
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "DOMContentLoaded", timestamp: 2 }, cmd.sessionId)
      pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 3 }, cmd.sessionId)
    })
    return { result: { frameId, loaderId } }
  }
  if (options?.handleSetContent === true && cmd.method === "Page.setDocumentContent") {
    const frameId = String(cmd.params?.frameId ?? "target-1")
    queueMicrotask(() => {
      pushEvent(
        "Page.lifecycleEvent",
        { frameId, loaderId: "content", name: "DOMContentLoaded", timestamp: 1 },
        cmd.sessionId
      )
      pushEvent("Page.lifecycleEvent", { frameId, loaderId: "content", name: "load", timestamp: 2 }, cmd.sessionId)
    })
    return { result: {} }
  }
  return undefined
}

export const makeCdpDialogMock = Effect.fnUntraced(function*(extra?: MockCdpHandler) {
  const decisions: Array<Record<string, unknown>> = []
  const mock = yield* makeMockBrowser((cmd, pushEvent) => {
    const custom = extra?.(cmd, pushEvent)
    if (custom !== undefined) return custom
    if (cmd.method === "Page.handleJavaScriptDialog") {
      decisions.push(cmd.params ?? {})
      return { result: {} }
    }
    return undefined
  })
  const makeFireDialog = (sessionId: string | undefined, url = "https://app.test") =>
  (
    type: "alert" | "confirm" | "prompt",
    message: string,
    defaultPrompt = ""
  ) =>
    Effect.sync(() => {
      mock.pushEvent(
        "Page.javascriptDialogOpening",
        { url, message, type, defaultPrompt },
        sessionId
      )
    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
  return { ...mock, decisions, makeFireDialog }
})

export const makeErrorWebSocketLayer = (
  onConnect?: (url: string, options: Socket.WebSocketConstructorOptions | undefined) => void
): Layer.Layer<Socket.WebSocketConstructor> =>
  Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
    onConnect?.(url, options)
    const fake = Object.assign(new EventTarget(), { close: () => {} }) as unknown as WebSocket
    queueMicrotask(() => fake.dispatchEvent(new Event("error")))
    return fake
  })

export const makeBidiHandshakeWebSocketLayer = (options?: {
  readonly sessionId?: string | undefined
  readonly browserName?: string | undefined
  readonly browserVersion?: string | undefined
  readonly userAgent?: string | undefined
  readonly onConnect?: ((url: string) => void) | undefined
  readonly onCommand?: (
    cmd: SentBidiCommand
  ) =>
    | { readonly result: Record<string, unknown> }
    | { readonly error: string; readonly message: string }
    | undefined
}): Layer.Layer<Socket.WebSocketConstructor> => {
  const browserName = options?.browserName ?? "firefox"
  const browserVersion = options?.browserVersion ?? "161.0"
  const userAgent = options?.userAgent ?? `${browserName}/${browserVersion}`
  return makeMockWebSocketLayer(
    (data, { sendMessage }) => {
      const cmd = JSON.parse(data) as SentBidiCommand
      const custom = options?.onCommand?.(cmd)
      if (custom !== undefined) {
        if ("error" in custom) {
          sendMessage({ type: "error", id: cmd.id, error: custom.error, message: custom.message })
        } else {
          sendMessage({ type: "success", id: cmd.id, result: custom.result })
        }
        return
      }
      let result: Record<string, unknown> = {}
      if (cmd.method === "session.status") result = { ready: true, message: "" }
      else if (cmd.method === "session.new") {
        result = {
          sessionId: options?.sessionId ?? "bidi-session-1",
          capabilities: {
            acceptInsecureCerts: false,
            browserName,
            browserVersion,
            platformName: "linux",
            setWindowRect: true,
            userAgent
          }
        }
      } else if (cmd.method === "session.subscribe") result = { subscription: "sub-1" }
      sendMessage({ type: "success", id: cmd.id, result })
    },
    options?.onConnect !== undefined ? { onConnect: options.onConnect } : undefined
  )
}

export const makeLocalHttpServer = Effect.fnUntraced(function*(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void
) {
  const openSockets = new Set<NodeHttp.ServerResponse>()
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const srv = NodeHttp.createServer((req, res) => {
        openSockets.add(res)
        res.on("close", () => openSockets.delete(res))
        handler(req, res)
      })
      srv.once("error", (err) => resume(Effect.die(err)))
      srv.listen(0, "127.0.0.1", () => resume(Effect.succeed(srv)))
    }),
    (srv) =>
      Effect.callback<void>((resume) => {
        for (const res of openSockets) res.destroy()
        openSockets.clear()
        srv.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* Effect.die(new Error("Expected TCP server address"))
  }
  return { server, port: address.port, url: `http://127.0.0.1:${address.port}` }
})

const noopFs = FileSystem.makeNoop({})

const executableFileInfo: FileSystem.File.Info = {
  type: "File",
  mode: 0o755,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.zero,
  blksize: Option.none(),
  blocks: Option.none()
}

export const makeMockExecutableFs = (
  hasPath: (path: string) => boolean,
  overrides?: Partial<FileSystem.FileSystem> | undefined
): FileSystem.FileSystem =>
  FileSystem.makeNoop({
    exists: (path) => Effect.succeed(hasPath(path)),
    stat: (path) => hasPath(path) ? Effect.succeed(executableFileInfo) : noopFs.stat(path),
    ...overrides
  })
