/**
 * Chromium / Chrome DevTools Protocol (CDP) browser launcher, connection
 * layers, and raw CDP escape hatches.
 *
 * Launches local Chromium processes using `--remote-debugging-pipe` over file
 * descriptors `3` and `4` (avoiding open TCP ports and
 * `Socket.WebSocketConstructor` requirements), connects to remote CDP
 * WebSocket or HTTP `/json/version` discovery endpoints, and exposes ambient
 * `CdpClient`, `CdpSession`, and command sending escape hatches via
 * {@link cdp}, {@link cdpSession}, and {@link send}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as EffectClock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as Browser from "./Browser.ts"
import * as BrowserError from "./BrowserError.ts"
import type * as BrowserPool from "./BrowserPool.ts"
import type * as Cdp from "./cdp/Cdp.ts"
import * as CdpClient from "./cdp/CdpClient.ts"
import * as CdpDiscovery from "./cdp/CdpDiscovery.ts"
import * as CdpTransport from "./cdp/CdpTransport.ts"
import * as Frame from "./Frame.ts"
import * as InternalCdpBrowser from "./internal/cdp/browser.ts"
import * as InternalCdpErrors from "./internal/cdp/errors.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalEncoding from "./internal/encoding.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalLauncher from "./internal/launcher.ts"
import type * as Page from "./Page.ts"

/**
 * Named Chromium browser release channel searched by {@link resolveExecutable}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Channel = "chrome" | "chrome-beta" | "chromium" | "msedge"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, {@link layerPool},
 * {@link launchCdp}, and {@link layerLaunchCdp}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions {
  /** Path to the browser executable. Auto-discovered via `channel`, `PATH`, and standard OS locations when omitted. */
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
  /** `true` uses Chromium's new headless mode (`--headless=new`); `"shell"` uses `--headless`. Defaults to `true`. */
  readonly headless?: boolean | "shell" | undefined
  readonly args?: ReadonlyArray<string> | undefined
  readonly ignoreDefaultArgs?: boolean | ReadonlyArray<string> | undefined
  /** Custom profile directory. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cwd?: string | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly maxMessageBytes?: number | undefined
}

const DEFAULT_ARGS: ReadonlyArray<string> = [
  "--allow-pre-commit-input",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-breakpad",
  "--disable-client-side-phishing-detection",
  "--disable-component-extensions-with-background-pages",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-extensions",
  "--disable-features=Translate,AcceptCHFrame,MediaRouter,OptimizationHints",
  "--disable-field-trial-config",
  "--disable-hang-monitor",
  "--disable-ipc-flooding-protection",
  "--disable-popup-blocking",
  "--disable-prompt-on-repost",
  "--disable-renderer-backgrounding",
  "--disable-search-engine-choice-screen",
  "--disable-sync",
  "--enable-automation",
  "--enable-features=CDPScreenshotNewSurface",
  "--force-color-profile=srgb",
  "--metrics-recording-only",
  "--mute-audio",
  "--no-default-browser-check",
  "--no-first-run",
  "--no-service-autorun",
  "--password-store=basic",
  "--use-mock-keychain"
]

const CHANNEL_CANDIDATES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  chrome: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
  ],
  "chrome-beta": [
    "/usr/bin/google-chrome-beta",
    "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"
  ],
  chromium: [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ],
  msedge: [
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ]
}

const buildLaunchArgs = (userDataDir: string, options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = []
  const ignore = options?.ignoreDefaultArgs
  const ignoredSet = Array.isArray(ignore) ? new Set(ignore) : undefined

  if (ignore !== true) {
    for (const flag of DEFAULT_ARGS) {
      if (ignoredSet === undefined || !ignoredSet.has(flag)) {
        args.push(flag)
      }
    }
  }

  const headless = options?.headless ?? true
  if (headless === true) {
    args.push("--headless=new")
  } else if (headless === "shell") {
    args.push("--headless")
  }

  const userArgs = options?.args
  if (
    headless !== false &&
    ignore !== true &&
    (ignoredSet === undefined || !ignoredSet.has("--no-startup-window")) &&
    (userArgs === undefined || !userArgs.includes("--no-startup-window"))
  ) {
    args.push("--no-startup-window")
  }

  args.push(`--user-data-dir=${userDataDir}`)
  args.push("--remote-debugging-pipe")

  if (userArgs !== undefined) {
    for (const flag of userArgs) {
      args.push(flag)
    }
  }

  return args
}

const CHANNEL_EXECUTABLE_NAMES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  chrome: ["google-chrome", "google-chrome-stable", "chrome"],
  "chrome-beta": ["google-chrome-beta"],
  chromium: ["chromium", "chromium-browser"],
  msedge: ["microsoft-edge", "microsoft-edge-stable", "msedge"]
}

const ENV_EXECUTABLE_KEYS = ["CHROME_PATH", "CHROMIUM_PATH", "GOOGLE_CHROME_BIN"] as const

const DEFAULT_CHANNELS: ReadonlyArray<Channel> = ["chrome", "chromium", "msedge", "chrome-beta"]

/**
 * Resolves a local Chromium executable path from `options`, configuration
 * variables (`CHROME_PATH`, `CHROMIUM_PATH`, `GOOGLE_CHROME_BIN`) read via the
 * ambient `ConfigProvider`, `PATH`, and standard OS installation paths.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const resolveExecutable = (options?: {
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  InternalLauncher.resolveExecutable({
    browserName: "Chromium",
    envKeys: ENV_EXECUTABLE_KEYS,
    defaultEnvKey: "CHROME_PATH",
    channelCandidates: CHANNEL_CANDIDATES,
    channelExecutableNames: CHANNEL_EXECUTABLE_NAMES,
    defaultChannels: DEFAULT_CHANNELS,
    executablePath: options?.executablePath,
    channel: options?.channel
  })

/**
 * Creates a scoped {@link Browser.Browser} over the {@link CdpClient.CdpClient}
 * service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host; user-supplied directories are not deleted
 * when the browser closes.
 *
 * @see {@link layerFromCdp} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromCdp = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved. Not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | CdpClient.CdpClient> =>
  InternalCdpBrowser.makeBrowser(
    options !== undefined
      ? { defaultTimeout: options.defaultTimeout, downloadsPath: options.downloadsPath }
      : undefined
  )

/**
 * Layer that provides {@link Browser.Browser} from the
 * {@link CdpClient.CdpClient} service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host; user-supplied directories are not deleted
 * when the browser closes.
 *
 * @see {@link fromCdp} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerFromCdp = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved. Not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Layer.Layer<Browser.Browser, BrowserError.BrowserError, CdpClient.CdpClient> =>
  Layer.effect(Browser.Browser, fromCdp(options))

/**
 * Options shared by {@link connect}, {@link layerConnect},
 * {@link makeWebSocket}, and {@link layerWebSocket}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions {
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

/**
 * Creates a scoped {@link Browser.Browser} connected directly to a CDP
 * WebSocket debugger URL (`ws://` or `wss://`).
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 * @see {@link connect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const transport = yield* CdpTransport.makeWebSocket(url, {
      openTimeout: options?.openTimeout,
      protocols: options?.protocols,
      headers: InternalEncoding.headerRecordFromInput(options?.headers),
      highWaterMark: options?.highWaterMark
    }).pipe(InternalCdpErrors.mapCdpError)
    const cdp = yield* CdpClient.make({ timeout: options?.cdpTimeout }).pipe(
      Effect.provideService(CdpTransport.CdpTransport, transport)
    )
    return yield* fromCdp({
      defaultTimeout: options?.defaultTimeout,
      downloadsPath: options?.downloadsPath
    }).pipe(
      Effect.provideService(CdpClient.CdpClient, cdp)
    )
  })

/**
 * Layer that connects a {@link Browser.Browser} directly to a CDP WebSocket
 * debugger URL (`ws://` or `wss://`).
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 * @see {@link layerConnect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, makeWebSocket(url, options))

/**
 * Creates a scoped {@link Browser.Browser} connected to either a CDP HTTP
 * discovery endpoint (resolved via `CdpDiscovery.getVersion`) or a direct
 * WebSocket debugger URL.
 *
 * @see {@link layerConnect} for the `Layer` variant
 * @see {@link makeWebSocket} to connect directly to a WebSocket URL without requiring `HttpClient`
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const connect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
> =>
  Effect.gen(function*() {
    const resolvedEndpoint = typeof endpoint === "string" ? endpoint : yield* endpoint
    if (/^wss?:\/\//i.test(resolvedEndpoint)) {
      return yield* makeWebSocket(resolvedEndpoint, options)
    }

    const discoveryHeaders = InternalEncoding.headerRecordFromInput(options?.headers)
    let discovery = CdpDiscovery.getVersion(resolvedEndpoint).pipe(InternalCdpErrors.mapCdpError)
    if (discoveryHeaders !== undefined && Object.keys(discoveryHeaders).length > 0) {
      discovery = Effect.updateService(
        discovery,
        HttpClient.HttpClient,
        HttpClient.mapRequest(HttpClientRequest.setHeaders(discoveryHeaders))
      )
    }
    const openTimeout = options?.openTimeout !== undefined ? Duration.fromInputUnsafe(options.openTimeout) : undefined
    const bounded = openTimeout !== undefined && !Duration.equals(openTimeout, Duration.infinity)
    let startMs = 0
    if (bounded) {
      startMs = yield* EffectClock.currentTimeMillis
      const formatted = Duration.format(openTimeout)
      discovery = discovery.pipe(
        Effect.timeoutOrElse({
          duration: openTimeout,
          orElse: () =>
            Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.TimeoutError({
                  operation: "Chromium.connect",
                  duration: formatted,
                  description: `Timed out discovering CDP endpoint ${resolvedEndpoint} after ${formatted}`
                })
              )
            )
        })
      )
    }
    const info = yield* discovery
    if (info.webSocketDebuggerUrl === undefined) {
      return yield* InternalErrors.fromReason(
        new BrowserError.LaunchError({
          description: `CDP endpoint ${resolvedEndpoint} did not return a webSocketDebuggerUrl`
        })
      )
    }
    const wsOptions = bounded
      ? {
        ...options,
        openTimeout: Duration.subtract(
          openTimeout,
          Duration.millis(Math.max(0, (yield* EffectClock.currentTimeMillis) - startMs))
        )
      }
      : options
    return yield* makeWebSocket(info.webSocketDebuggerUrl, wsOptions)
  })

/**
 * Layer that connects a {@link Browser.Browser} to either a CDP HTTP discovery
 * endpoint (resolved via `CdpDiscovery.getVersion`) or a direct WebSocket
 * debugger URL.
 *
 * **Example** (Connecting to a remote Chromium DevTools endpoint)
 *
 * ```ts
 * import { NodeHttpClient } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Chromium, Page } from "kurogo"
 *
 * const RemoteBrowser = Chromium.layerConnect("http://127.0.0.1:9222").pipe(
 *   Layer.provide(Layer.mergeAll(NodeHttpClient.layerUndici, Socket.layerWebSocketConstructorGlobal))
 * )
 *
 * const program = Page.goto("https://example.com").pipe(
 *   Effect.andThen(Page.title),
 *   Page.withIsolated(),
 *   Effect.provide(RemoteBrowser)
 * )
 * ```
 *
 * @see {@link connect} for the scoped `Effect` variant
 * @see {@link layerWebSocket} to connect directly to a WebSocket URL without requiring `HttpClient`
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerConnect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, HttpClient.HttpClient | Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, connect(endpoint, options))

const launchChromiumProcess = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({
    executablePath: options?.executablePath,
    channel: options?.channel
  })

  const userDataDir = options?.userDataDir !== undefined
    ? options.userDataDir
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-",
      executablePath,
      description: "Failed to create temporary Chromium user-data-dir"
    })

  const argv = buildLaunchArgs(userDataDir, options)
  const command = ChildProcess.make(executablePath, argv, {
    cwd: options?.cwd,
    env: options?.env,
    extendEnv: true,
    additionalFds: {
      fd3: { type: "input" },
      fd4: { type: "output" }
    }
  })

  const handle = yield* command.pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath,
          description: "Failed to spawn Chromium process",
          cause
        })
      )
    )
  )

  const stderrLines: Array<string> = []
  let stderrLen = 0
  const stderrFiber = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.catch(() => Stream.empty),
    Stream.runForEach((line) =>
      Effect.sync(() => {
        const trimmed = line.trim()
        if (trimmed.length === 0) return
        stderrLines.push(trimmed)
        stderrLen += trimmed.length + 1
        while (stderrLen > 2048 && stderrLines.length > 1) {
          stderrLen -= stderrLines.shift()!.length + 1
        }
      })
    ),
    Effect.forkScoped
  )

  const transport = yield* CdpTransport.makeChildProcess(handle, {
    maxMessageBytes: options?.maxMessageBytes
  })

  const cdp = yield* CdpClient.make({ timeout: options?.cdpTimeout }).pipe(
    Effect.provideService(CdpTransport.CdpTransport, transport)
  )

  return {
    cdp,
    executablePath,
    handle,
    stderrFiber,
    getStderrTail: (): string => stderrLines.join("\n").slice(-2048).trim()
  }
})

/**
 * Launches a scoped Chromium process over `--remote-debugging-pipe` and returns
 * a connected {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launchCdp: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = (options) => Effect.map(launchChromiumProcess(options), (launched) => launched.cdp)

/**
 * Layer that launches Chromium over `--remote-debugging-pipe` and provides
 * {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerLaunchCdp = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => Layer.effect(CdpClient.CdpClient, launchCdp(options))

/**
 * Launches a scoped Chromium process over `--remote-debugging-pipe` and returns
 * a high-level {@link Browser.Browser}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launch: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const tempDownloadsRoot = options?.downloadsPath === undefined
    ? yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-downloads-",
      executablePath: options?.executablePath,
      description: "Failed to create temporary Chromium downloads directory"
    })
    : undefined
  const launched = yield* launchChromiumProcess(options)
  return yield* InternalCdpBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    downloadsPath: options?.downloadsPath,
    tempDownloadsRoot,
    fs
  }).pipe(
    Effect.provideService(CdpClient.CdpClient, launched.cdp),
    Effect.catch((error) => {
      if (error.reason._tag !== "TransportError" && error.reason._tag !== "ClosedError") {
        return Effect.fail(error)
      }
      return Effect.gen(function*() {
        const running = yield* launched.handle.isRunning.pipe(Effect.orElseSucceed(() => true))
        if (running) return yield* Effect.fail(error)
        yield* Fiber.await(launched.stderrFiber).pipe(Effect.timeoutOption("250 millis"))
        const exitCode = yield* launched.handle.exitCode.pipe(
          Effect.timeoutOption("1 second"),
          Effect.orElseSucceed(() => Option.none()),
          Effect.map(Option.getOrUndefined)
        )
        const stderr = launched.getStderrTail()
        return yield* Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.LaunchError({
              executablePath: launched.executablePath,
              exitCode: exitCode !== undefined ? Number(exitCode) : undefined,
              stderr: stderr.length > 0 ? stderr : undefined,
              description: `Chromium exited before completing startup${stderr.length > 0 ? `: ${stderr}` : ""}`,
              cause: error
            })
          )
        )
      })
    })
  )
})

/**
 * Layer that launches Chromium over `--remote-debugging-pipe` and provides
 * {@link Browser.Browser}.
 *
 * **Example** (Launching local headless Chromium and reading a page title)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import { Chromium, Page } from "kurogo"
 *
 * const BrowserLayer = Chromium.layerLaunch().pipe(Layer.provide(NodeServices.layer))
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("https://example.com")
 *   return yield* Page.title
 * }).pipe(Page.withIsolated(), Effect.provide(BrowserLayer))
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerLaunch = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  Browser.Browser,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => Layer.effect(Browser.Browser, launch(options))

/**
 * Layer that launches and manages a {@link BrowserPool.BrowserPool} of local
 * Chromium processes over `--remote-debugging-pipe`.
 *
 * **When to use**
 *
 * Use when you want callers to yield isolated pages directly through
 * {@link BrowserPool.layerPage} or {@link BrowserPool.withPage} while Chromium
 * processes, temporary profile directories, and concurrency limits are managed
 * automatically.
 *
 * **Gotchas**
 *
 * Setting a shared `userDataDir` is only safe when `max` is `1`, because
 * Chromium locks its profile directory per running process. Omit `userDataDir`
 * to allocate an isolated temporary profile for each pooled browser.
 *
 * @see {@link layerLaunch} for a single unpooled {@link Browser.Browser} layer
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerPool = (
  options?: (LaunchOptions & BrowserPool.PoolOptions) | undefined
): Layer.Layer<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => InternalLauncher.layerPoolFor(launch(options), options)

/**
 * Extracts the underlying root {@link CdpClient.CdpClient} from the ambient
 * CDP-backed {@link Browser.Browser} service in context.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when called against a
 * browser backed by a non-CDP protocol.
 *
 * @see {@link cdpSession} for extracting the ambient frame's `CdpSession`
 * @see {@link send} for sending a typed CDP command directly
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const cdp: Effect.Effect<CdpClient.CdpClient, BrowserError.BrowserError, Browser.Browser> = Effect.flatMap(
  Browser.Browser,
  (browser) => {
    const client = InternalDrivers.getBrowserDriver(browser).cdpClient
    return client !== undefined
      ? Effect.succeed(client)
      : Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: "cdp",
            description: "CDP client is not available on this browser backend"
          })
        )
      )
  }
)

/**
 * Extracts the underlying {@link CdpClient.CdpSession} from the ambient
 * CDP-backed {@link Frame.Frame} service in context.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when called against a
 * frame backed by a non-CDP protocol. The raw CDP target identifier is
 * available on the returned session via `session.targetId`.
 *
 * @see {@link cdp} for extracting the ambient browser's root `CdpClient`
 * @see {@link send} for sending a typed CDP command directly
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const cdpSession: Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError, Frame.Frame> = Effect.flatMap(
  Frame.Frame,
  (frame) => {
    const session = InternalDrivers.getFrameDriver(frame).cdpSession
    return session !== undefined
      ? Effect.succeed(session)
      : Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: "cdpSession",
            description: "CDP session is not available on this browser backend"
          })
        )
      )
  }
)

/**
 * Sends a typed Chrome DevTools Protocol {@link Cdp.Command} to the ambient
 * {@link Frame.Frame}'s {@link CdpClient.CdpSession}, mapping any `CdpError` to
 * {@link BrowserError.BrowserError}.
 *
 * **Details**
 *
 * Commands whose parameter type is `void` or has no required properties may
 * omit `params`; commands with required parameters enforce passing them at
 * compile time. Fails with {@link BrowserError.UnsupportedError} when called
 * against a non-CDP browser backend.
 *
 * **Example** (Sending a typed CDP command to the current frame)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Chromium, Page } from "kurogo"
 * import { Emulation } from "kurogo/cdp-protocol"
 *
 * const program = Effect.gen(function*() {
 *   yield* Chromium.send(Emulation.setCPUThrottlingRate, { rate: 4 })
 *   yield* Page.goto("https://example.com")
 * })
 * ```
 *
 * @see {@link cdpSession} for accessing the raw `CdpSession` directly
 * @see {@link cdp} for accessing the root `CdpClient`
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const send = <Method extends string, Params, Result>(
  command: Cdp.Command<Method, Params, Result>,
  ...args: CdpClient.CommandArgs<Params>
): Effect.Effect<Result, BrowserError.BrowserError, Frame.Frame> =>
  Effect.flatMap(cdpSession, (session) => session.send(command, ...args).pipe(InternalCdpErrors.mapCdpError))
