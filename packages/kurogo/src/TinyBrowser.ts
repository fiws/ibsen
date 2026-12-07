/**
 * TinyBrowser / W3C WebDriver BiDi launcher, daemon connection layers, pool
 * layer, and raw BiDi escape hatches.
 *
 * Launches local `tinybrowser daemon serve` processes with isolated data and
 * runtime directories on an ephemeral loopback port and connects over W3C
 * WebDriver BiDi (`/session`), exposing ambient WebDriver BiDi escape hatches
 * via {@link bidi}, {@link bidiContext}, and {@link send}. To drive a running
 * TinyBrowser daemon over CDP instead, pass its HTTP URL to `Chromium.connect`
 * or `Chromium.layerConnect`.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import type * as BrowsingContext from "./bidi-protocol/BrowsingContext.ts"
import type * as Session from "./bidi-protocol/Session.ts"
import type * as Bidi from "./bidi/Bidi.ts"
import * as BidiClient from "./bidi/BidiClient.ts"
import * as Browser from "./Browser.ts"
import * as BrowserError from "./BrowserError.ts"
import type * as BrowserPool from "./BrowserPool.ts"
import type * as Frame from "./Frame.ts"
import * as InternalBidiBrowser from "./internal/bidi/browser.ts"
import * as InternalBidiErrors from "./internal/bidi/errors.ts"
import * as InternalEncoding from "./internal/encoding.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalLauncher from "./internal/launcher.ts"
import type * as Page from "./Page.ts"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, and {@link layerPool}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions {
  /** Path to the `tinybrowser` executable. Auto-discovered via environment variables, `PATH`, local `node_modules`, and standard install locations when omitted. */
  readonly executablePath?: string | undefined
  /** Profile name passed via `--profile <NAME>` (`[A-Za-z0-9._-]+`, max 64 bytes). */
  readonly profile?: string | undefined
  /** Loopback port passed via `--port <PORT>` (`0..=65535`). Omit (or pass `0`) to bind an OS-assigned ephemeral port. */
  readonly port?: number | undefined
  /** Whether to enable the renderer OS process sandbox. Pass `false` to append `--no-sandbox`. Defaults to `true`. */
  readonly sandbox?: boolean | undefined
  /** Extra CLI flags appended to `tinybrowser daemon serve` (such as `--proxy`, `--user-agent`, `--resolve`, `--tls-ca`, `--log-level`). */
  readonly args?: ReadonlyArray<string> | undefined
  /** Custom data directory set as `XDG_DATA_HOME` for the daemon process. When omitted, a scoped temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  /** Extra capabilities merged into BiDi `session.new`'s `alwaysMatch` object. */
  readonly capabilities?: Session.CapabilityRequest | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cwd?: string | undefined
  /** Maximum time to wait for `tinybrowser daemon serve` to advertise its JSON ready line. Defaults to `"15 seconds"`. */
  readonly launchTimeout?: Duration.Input | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly bidiTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
}

/**
 * Options shared by {@link connect}, {@link layerConnect},
 * {@link makeWebSocket}, and {@link layerWebSocket}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions {
  readonly bidiTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly openTimeout?: Duration.Input | undefined
  /** Extra capabilities merged into BiDi `session.new`'s `alwaysMatch` object. */
  readonly capabilities?: Session.CapabilityRequest | undefined
  /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

const ENV_EXECUTABLE_KEYS = ["TINYBROWSER_PATH", "TINYBROWSER_BINARY", "TINYBROWSER_BIN"] as const

const FIXED_CANDIDATES: ReadonlyArray<string> = [
  "/usr/local/bin/tinybrowser",
  "/opt/homebrew/bin/tinybrowser",
  "/usr/bin/tinybrowser"
]

const joinPaths = (...segments: ReadonlyArray<string>): string => segments.reduce(InternalFiles.joinPath)

const fileUrlToDir = (url: string): string | undefined => {
  if (!url.startsWith("file://")) return undefined
  try {
    let pathname = decodeURIComponent(new URL(url).pathname)
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1)
    return InternalFiles.getParentDirectory(pathname)
  } catch {
    return undefined
  }
}

const collectNodeModulesCandidates = (startDir: string): ReadonlyArray<string> => {
  const out: Array<string> = []
  const win = InternalLauncher.isWindowsPath(startDir)
  for (let cur: string | undefined = startDir, depth = 0; cur !== undefined && depth < 16; depth++) {
    out.push(
      win
        ? joinPaths(cur, "node_modules", "@tinybrowser", "cli-win32-x64", "bin", "tinybrowser.exe")
        : joinPaths(cur, "node_modules", ".bin", "tinybrowser")
    )
    const parent = InternalFiles.getParentDirectory(cur)
    if (parent === cur) break
    cur = parent
  }
  return out
}

const parseDaemonReadyLine = (line: string): string | undefined => {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown> | null
    if (typeof parsed !== "object" || parsed === null) return undefined
    if (typeof parsed.url === "string" && parsed.url.length > 0) return parsed.url
    if (
      typeof parsed.host === "string" &&
      parsed.host.length > 0 &&
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0
    ) {
      return `http://${parsed.host}:${parsed.port}`
    }
    return undefined
  } catch {
    return undefined
  }
}

const buildLaunchArgs = (options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = ["daemon", "serve"]
  if (options?.profile !== undefined) args.push("--profile", options.profile)
  if (options?.port !== undefined) args.push("--port", String(options.port))
  if (options?.sandbox === false) args.push("--no-sandbox")
  if (options?.args !== undefined) args.push(...options.args)
  return args
}

/**
 * Resolves a local TinyBrowser executable path from `options`, configuration
 * variables (`TINYBROWSER_PATH`, `TINYBROWSER_BINARY`, `TINYBROWSER_BIN`),
 * standard install directories, `PATH`, local `node_modules` binaries, and
 * common OS locations read via the ambient `ConfigProvider`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const resolveExecutable = (options?: {
  readonly executablePath?: string | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem

    if (options?.executablePath !== undefined) {
      const status = yield* InternalLauncher.checkExecutable(fs, options.executablePath)
      if (status !== "ok") {
        return yield* InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: options.executablePath,
            description: status === "missing"
              ? "Configured TinyBrowser executable path does not exist"
              : "Configured TinyBrowser executable path is not an executable file"
          })
        )
      }
      return options.executablePath
    }

    const candidates = new Set<string>()
    for (const key of ENV_EXECUTABLE_KEYS) {
      const value = yield* InternalLauncher.readConfigString(key)
      if (value !== undefined) candidates.add(value)
    }

    const installDir = yield* InternalLauncher.readConfigString("TINYBROWSER_INSTALL_DIR")
    if (installDir !== undefined) {
      candidates.add(joinPaths(installDir, "tinybrowser"))
      candidates.add(joinPaths(installDir, "tinybrowser.exe"))
    }
    const prefix = yield* InternalLauncher.readConfigString("PREFIX")
    if (prefix !== undefined) candidates.add(joinPaths(prefix, "bin", "tinybrowser"))
    const xdgBinHome = yield* InternalLauncher.readConfigString("XDG_BIN_HOME")
    if (xdgBinHome !== undefined) candidates.add(joinPaths(xdgBinHome, "tinybrowser"))
    const home = yield* InternalLauncher.readConfigString("HOME")
    if (home !== undefined) {
      candidates.add(joinPaths(home, ".local", "bin", "tinybrowser"))
      candidates.add(joinPaths(home, ".cargo", "bin", "tinybrowser"))
    }
    const localAppData = yield* InternalLauncher.readConfigString("LOCALAPPDATA")
    if (localAppData !== undefined) {
      candidates.add(joinPaths(localAppData, "tinybrowser", "bin", "tinybrowser.exe"))
    }

    for (const c of yield* InternalLauncher.collectPathCandidates(["tinybrowser"])) {
      candidates.add(c)
    }

    const cwd = yield* fs.realPath(".").pipe(Effect.orElseSucceed(() => undefined))
    if (cwd !== undefined && (cwd.startsWith("/") || InternalLauncher.isWindowsPath(cwd))) {
      for (const c of collectNodeModulesCandidates(cwd)) candidates.add(c)
    }
    const moduleDir = fileUrlToDir(import.meta.url)
    if (moduleDir !== undefined) {
      for (const c of collectNodeModulesCandidates(moduleDir)) candidates.add(c)
    }
    for (const c of FIXED_CANDIDATES) candidates.add(c)

    for (const candidate of candidates) {
      if ((yield* InternalLauncher.checkExecutable(fs, candidate)) === "ok") {
        return candidate
      }
    }

    return yield* InternalErrors.fromReason(
      new BrowserError.LaunchError({
        description: "Could not locate a TinyBrowser executable; pass executablePath or set TINYBROWSER_PATH"
      })
    )
  })

/**
 * Creates a scoped {@link Browser.Browser} connected directly to a TinyBrowser
 * WebDriver BiDi WebSocket URL (`ws://` or `wss://`).
 *
 * **Details**
 *
 * If the URL path is empty or `/`, `/session` is appended automatically.
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 * @see {@link connect} to also accept `http://` or `https://` daemon URLs
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalBidiBrowser.connectBidiWebSocket(url, options)

/**
 * Layer that connects a {@link Browser.Browser} directly to a TinyBrowser
 * WebDriver BiDi WebSocket URL (`ws://` or `wss://`).
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 * @see {@link layerConnect} to also accept `http://` or `https://` daemon URLs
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
 * Creates a scoped {@link Browser.Browser} connected to a running TinyBrowser
 * daemon over W3C WebDriver BiDi.
 *
 * **Details**
 *
 * Accepts the HTTP URL printed by `tinybrowser daemon start` (such as
 * `http://127.0.0.1:41234`) or a WebDriver BiDi WebSocket URL
 * (`ws://127.0.0.1:41234/session`). HTTP schemes are upgraded to WebSocket
 * schemes and empty or `/` paths default to `/session`.
 *
 * @see {@link layerConnect} for the `Layer` variant
 * @see {@link makeWebSocket} to connect without upgrading HTTP schemes
 * @see {@link launch} for spawning a managed local TinyBrowser daemon
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const connect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalBidiBrowser.connectBidiWebSocket(endpoint, { ...options, upgradeHttp: true })

/**
 * Layer that connects a {@link Browser.Browser} to a running TinyBrowser daemon
 * over W3C WebDriver BiDi.
 *
 * **Example** (Connecting to an already-running TinyBrowser daemon)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Page, TinyBrowser } from "kurogo"
 *
 * const DaemonBrowser = TinyBrowser.layerConnect("http://127.0.0.1:41234").pipe(
 *   Layer.provide(Socket.layerWebSocketConstructorGlobal)
 * )
 *
 * const program = Page.goto("https://example.com").pipe(
 *   Effect.andThen(Page.title),
 *   Page.withIsolated(),
 *   Effect.provide(DaemonBrowser)
 * )
 * ```
 *
 * @see {@link connect} for the scoped `Effect` variant
 * @see {@link layerWebSocket} to connect without upgrading HTTP schemes
 * @see {@link layerLaunch} for spawning a managed local TinyBrowser daemon
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerConnect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, connect(endpoint, options))

/**
 * Launches a scoped foreground `tinybrowser daemon serve` process over W3C
 * WebDriver BiDi and returns a high-level {@link Browser.Browser}.
 *
 * **Details**
 *
 * Allocates isolated temporary data and download directories automatically so
 * concurrent instances do not collide with a persistent host daemon, and cleans
 * them up after the daemon exits when the enclosing `Scope` closes.
 *
 * **Gotchas**
 *
 * Provide `Socket.layerWebSocketConstructorGlobal` (or another
 * `Socket.WebSocketConstructor`) alongside `ChildProcessSpawner` and
 * `FileSystem`. Features not yet implemented by TinyBrowser (such as
 * `Page.pdf`) fail with {@link BrowserError.UnsupportedError}.
 *
 * @see {@link layerLaunch} for the `Layer` variant
 * @see {@link layerPool} for managing a pool of TinyBrowser processes
 * @see {@link connect} for attaching to an already running daemon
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
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({ executablePath: options?.executablePath })
  const explicitDownloadsPath = options?.downloadsPath !== undefined

  // Allocate temp dirs BEFORE spawning TinyBrowser so LIFO stops the daemon before removing them
  const downloadsPath = explicitDownloadsPath
    ? options.downloadsPath!
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-tinybrowser-downloads-",
      executablePath,
      description: "Failed to create temporary TinyBrowser downloads directory"
    })

  const rawEnvDataHome = options?.env?.XDG_DATA_HOME
  const dataDir: string | Redacted.Redacted<string> = options?.userDataDir !== undefined
    ? options.userDataDir
    : rawEnvDataHome !== undefined && InternalEncoding.revealSecret(rawEnvDataHome).length > 0
    ? rawEnvDataHome
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-tinybrowser-",
      executablePath,
      description: "Failed to create temporary TinyBrowser data directory"
    })

  const childEnv: Record<string, string | Redacted.Redacted<string> | undefined> = {
    ...options?.env,
    XDG_DATA_HOME: dataDir,
    TINYBROWSER_START_HANDSHAKE: undefined
  }
  if (options?.env === undefined || !("XDG_RUNTIME_DIR" in options.env)) {
    childEnv.XDG_RUNTIME_DIR = undefined
  }

  const handle = yield* ChildProcess.make(executablePath, buildLaunchArgs(options), {
    cwd: options?.cwd,
    env: childEnv,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  }).pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath,
          description: "Failed to spawn TinyBrowser process",
          cause
        })
      )
    )
  )

  const baseUrl = yield* InternalLauncher.waitForProcessEndpoint({
    handle,
    executablePath,
    matchLine: (line, source) => (source === "stdout" ? parseDaemonReadyLine(line) : undefined),
    launchTimeout: options?.launchTimeout,
    exitMessage: "TinyBrowser exited before advertising a daemon endpoint",
    timeoutMessage: "Timed out waiting for TinyBrowser daemon endpoint"
  })

  const client = yield* BidiClient.makeWebSocket(InternalBidiBrowser.normalizeBidiEndpoint(baseUrl, true), {
    openTimeout: options?.openTimeout,
    timeout: options?.bidiTimeout
  }).pipe(InternalBidiErrors.mapBidiError)

  return yield* InternalBidiBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    capabilities: options?.capabilities,
    downloadsPath,
    explicitDownloadsPath,
    fs
  }).pipe(Effect.provideService(BidiClient.BidiClient, client))
})

/**
 * Layer that launches a local TinyBrowser daemon over W3C WebDriver BiDi and
 * provides {@link Browser.Browser}.
 *
 * **Example** (Launching a scoped local TinyBrowser daemon)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Page, TinyBrowser } from "kurogo"
 *
 * const BrowserLayer = TinyBrowser.layerLaunch().pipe(
 *   Layer.provide(Layer.mergeAll(NodeServices.layer, Socket.layerWebSocketConstructorGlobal))
 * )
 *
 * const program = Effect.gen(function*() {
 *   yield* Page.goto("https://example.com")
 *   return yield* Page.title
 * }).pipe(Page.withIsolated(), Effect.provide(BrowserLayer))
 * ```
 *
 * @see {@link launch} for the scoped `Effect` variant
 * @see {@link layerPool} for managing a pool of TinyBrowser processes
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => Layer.effect(Browser.Browser, launch(options))

/**
 * Layer that launches and manages a {@link BrowserPool.BrowserPool} of local
 * TinyBrowser processes over W3C WebDriver BiDi.
 *
 * **Gotchas**
 *
 * Setting a shared `userDataDir` or a fixed non-zero `port` is only safe when
 * `max` is `1`. Omit both so each pooled daemon allocates an isolated temporary
 * data directory and ephemeral port.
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => InternalLauncher.layerPoolFor(launch(options), options)

/**
 * Reads the underlying root {@link BidiClient.BidiClient} from the ambient
 * BiDi-backed {@link Browser.Browser} service in context.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when the ambient browser is
 * backed by a non-BiDi protocol.
 *
 * @see {@link bidiContext} for reading the ambient frame's BiDi browsing context ID
 * @see {@link send} for sending a typed BiDi command using the ambient frame's BiDi client
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const bidi: Effect.Effect<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  Browser.Browser
> = InternalBidiBrowser.bidiClientAccessor

/**
 * Reads the underlying W3C WebDriver BiDi browsing context identifier from the
 * ambient BiDi-backed {@link Frame.Frame} service in context.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when the ambient frame is
 * backed by a non-BiDi protocol.
 *
 * @see {@link bidi} for reading the browser's root `BidiClient`
 * @see {@link send} for sending a typed BiDi command using the ambient frame's BiDi client
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const bidiContext: Effect.Effect<
  BrowsingContext.BrowsingContext,
  BrowserError.BrowserError,
  Frame.Frame
> = InternalBidiBrowser.bidiContextAccessor

/**
 * Sends a typed W3C WebDriver BiDi {@link Bidi.Command} over the underlying
 * {@link BidiClient.BidiClient} reachable from the ambient {@link Frame.Frame}
 * service in context, mapping protocol or transport failures to
 * {@link BrowserError.BrowserError}.
 *
 * **Details**
 *
 * Requires {@link Frame.Frame} so raw BiDi commands can be sent inside
 * `BrowserPool.withPage`, `Page.withIsolated`, and `Frame.within` without
 * needing {@link Browser.Browser} in context. Preserves the exact parameter
 * requirement and result typing of {@link BidiClient.BidiClient.send}. Fails
 * with {@link BrowserError.UnsupportedError} when run against a non-BiDi
 * backend.
 *
 * **Gotchas**
 *
 * Unlike CDP sessions, WebDriver BiDi commands are dispatched on the root
 * `BidiClient` and are not implicitly scoped to the ambient frame; commands
 * that target a specific browsing context must pass
 * `yield* TinyBrowser.bidiContext` explicitly in their parameters.
 *
 * @see {@link bidiContext} for reading the ambient frame's BiDi browsing context ID
 * @see {@link bidi} for reading the browser's root `BidiClient`
 *
 * @stability experimental
 * @category accessors
 * @since 0.1.0
 */
export const send: <Method extends string, Params, Result>(
  command: Bidi.Command<Method, Params, Result>,
  ...args: BidiClient.CommandArgs<Params>
) => Effect.Effect<Result, BrowserError.BrowserError, Frame.Frame> = InternalBidiBrowser.sendBidiCommand
