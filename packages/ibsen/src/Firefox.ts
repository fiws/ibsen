/**
 * Firefox / W3C WebDriver BiDi browser launcher, connection layers, and raw
 * BiDi escape hatches.
 *
 * Launches local Firefox processes with `--remote-debugging-port=0` and
 * connects to the WebDriver BiDi WebSocket endpoint advertised on stderr,
 * connects directly to remote BiDi WebSocket endpoints, and exposes ambient
 * WebDriver BiDi escape hatches via {@link bidi}, {@link bidiContext}, and
 * {@link send}.
 *
 * @stability experimental
 * @since 4.1.6
 */
import type * as BrowsingContext from "@ibsen/bidi-protocol/BrowsingContext"
import type * as Session from "@ibsen/bidi-protocol/Session"
import type * as Bidi from "@ibsen/bidi/Bidi"
import * as BidiClient from "@ibsen/bidi/BidiClient"
import * as BidiTransport from "@ibsen/bidi/BidiTransport"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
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
import * as BrowserPool from "./BrowserPool.ts"
import * as Frame from "./Frame.ts"
import * as InternalBidiBrowser from "./internal/bidi/browser.ts"
import * as InternalBidiErrors from "./internal/bidi/errors.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalEncoding from "./internal/encoding.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalLauncher from "./internal/launcher.ts"

/**
 * Named Firefox browser release channel searched by {@link resolveExecutable}.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export type Channel = "firefox" | "firefox-beta" | "firefox-nightly" | "firefox-esr"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, {@link launchBidi},
 * and {@link layerLaunchBidi}.
 *
 * @stability experimental
 * @category models
 * @since 4.1.6
 */
export interface LaunchOptions {
  /** Path to the Firefox executable. Auto-discovered via `channel` and standard OS locations when omitted. */
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
  /** Run Firefox in headless mode (`--headless`). Defaults to `true`. */
  readonly headless?: boolean | undefined
  readonly args?: ReadonlyArray<string> | undefined
  /** Custom profile directory. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  /** Extra Firefox preferences written to `user.js` in the launched profile directory. */
  readonly prefs?: Readonly<Record<string, string | number | boolean>> | undefined
  /** Extra capabilities merged into `session.new`'s `alwaysMatch` object. */
  readonly capabilities?: Session.CapabilityRequest | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly cwd?: string | undefined
  /** Maximum time to wait for Firefox to advertise its WebDriver BiDi WebSocket URL. Defaults to `"15 seconds"`. */
  readonly launchTimeout?: Duration.Input | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly bidiTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
}

const DEFAULT_PREFS: Readonly<Record<string, string | number | boolean>> = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage": "about:blank",
  "browser.startup.page": 0,
  "browser.tabs.warnOnClose": false,
  "datareporting.policy.firstRunURL": "",
  "remote.active-protocols": 1,
  "toolkit.telemetry.reportingpolicy.firstRun": false
}

const CHANNEL_CANDIDATES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  firefox: [
    "/usr/bin/firefox",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe"
  ],
  "firefox-beta": [
    "/usr/bin/firefox-beta",
    "/Applications/Firefox Beta.app/Contents/MacOS/firefox"
  ],
  "firefox-nightly": [
    "/usr/bin/firefox-nightly",
    "/usr/bin/firefox-trunk",
    "/Applications/Firefox Nightly.app/Contents/MacOS/firefox",
    "C:\\Program Files\\Firefox Nightly\\firefox.exe"
  ],
  "firefox-esr": [
    "/usr/bin/firefox-esr",
    "/Applications/Firefox.app/Contents/MacOS/firefox"
  ]
}

const ENV_EXECUTABLE_KEYS = ["FIREFOX_PATH", "FIREFOX_BIN"] as const

const DEFAULT_CHANNELS: ReadonlyArray<Channel> = ["firefox", "firefox-esr", "firefox-beta", "firefox-nightly"]

const formatUserJs = (prefs: Readonly<Record<string, string | number | boolean>>): string =>
  Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
    .join("\n") + "\n"

const buildLaunchArgs = (profileDir: string, options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = []
  if (options?.headless !== false) {
    args.push("--headless")
  }
  args.push("--no-remote", "-profile", profileDir, "--remote-debugging-port=0")
  if (options?.args !== undefined) {
    for (const flag of options.args) {
      args.push(flag)
    }
  }
  args.push("about:blank")
  return args
}

const normalizeBidiEndpoint = (endpoint: string): string => {
  try {
    const parsed = new URL(endpoint)
    if (parsed.pathname === "" || parsed.pathname === "/") {
      parsed.pathname = "/session"
    }
    return parsed.toString()
  } catch {
    return endpoint
  }
}

const BIDI_LISTENING_RE = /WebDriver BiDi listening on (wss?:\/\/[^\s]+)/

/**
 * Resolves a local Firefox executable path from `options`, configuration
 * variables (`FIREFOX_PATH`, `FIREFOX_BIN`) read via the ambient
 * `ConfigProvider`, and standard OS installation paths.
 *
 * @stability experimental
 * @category discovery
 * @since 4.1.6
 */
export const resolveExecutable = (options?: {
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  InternalLauncher.resolveExecutable({
    browserName: "Firefox",
    envKeys: ENV_EXECUTABLE_KEYS,
    defaultEnvKey: "FIREFOX_PATH",
    channelCandidates: CHANNEL_CANDIDATES,
    defaultChannels: DEFAULT_CHANNELS,
    executablePath: options?.executablePath,
    channel: options?.channel
  })

/**
 * Creates a scoped {@link Browser.Browser} over the
 * {@link BidiClient.BidiClient} service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host and is not deleted when the browser
 * closes.
 *
 * @see {@link layerFromBidi} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 4.1.6
 */
export const fromBidi = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly capabilities?: Session.CapabilityRequest | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved; not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | BidiClient.BidiClient> =>
  InternalBidiBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    capabilities: options?.capabilities,
    downloadsPath: options?.downloadsPath,
    explicitDownloadsPath: options?.downloadsPath !== undefined
  })

/**
 * Layer that provides {@link Browser.Browser} from the
 * {@link BidiClient.BidiClient} service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host and is not deleted when the browser
 * closes.
 *
 * @see {@link fromBidi} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
 */
export const layerFromBidi = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly capabilities?: Session.CapabilityRequest | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved; not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Layer.Layer<Browser.Browser, BrowserError.BrowserError, BidiClient.BidiClient> =>
  Layer.effect(Browser.Browser, fromBidi(options))

/**
 * Creates a scoped {@link Browser.Browser} connected directly to a WebDriver
 * BiDi WebSocket URL (`ws://` or `wss://`).
 *
 * **Details**
 *
 * If the URL path is empty or `/`, `/session` is appended automatically. When
 * `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the remote browser host and is not deleted when the
 * browser closes.
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 4.1.6
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly bidiTimeout?: Duration.Input | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly openTimeout?: Duration.Input | undefined
    readonly capabilities?: Session.CapabilityRequest | undefined
    /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
    readonly downloadsPath?: string | undefined
    readonly headers?: Readonly<Record<string, string | Redacted.Redacted<string>>> | undefined
    readonly highWaterMark?: number | undefined
    readonly protocols?: string | Array<string> | undefined
  } | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const resolvedUrl = typeof url === "string" ? normalizeBidiEndpoint(url) : Effect.map(url, normalizeBidiEndpoint)
    const transport = yield* BidiTransport.makeWebSocket(resolvedUrl, {
      openTimeout: options?.openTimeout,
      protocols: options?.protocols,
      headers: InternalEncoding.headerRecordFromInput(options?.headers),
      highWaterMark: options?.highWaterMark
    }).pipe(InternalBidiErrors.mapBidiError)
    const client = yield* BidiClient.make({ timeout: options?.bidiTimeout }).pipe(
      Effect.provideService(BidiTransport.BidiTransport, transport)
    )
    return yield* fromBidi({
      defaultTimeout: options?.defaultTimeout,
      capabilities: options?.capabilities,
      downloadsPath: options?.downloadsPath
    }).pipe(Effect.provideService(BidiClient.BidiClient, client))
  })

/**
 * Layer that connects a {@link Browser.Browser} directly to a WebDriver BiDi
 * WebSocket URL (`ws://` or `wss://`).
 *
 * **Details**
 *
 * If the URL path is empty or `/`, `/session` is appended automatically.
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: {
    readonly bidiTimeout?: Duration.Input | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly openTimeout?: Duration.Input | undefined
    readonly capabilities?: Session.CapabilityRequest | undefined
    /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
    readonly downloadsPath?: string | undefined
    readonly headers?: Readonly<Record<string, string | Redacted.Redacted<string>>> | undefined
    readonly highWaterMark?: number | undefined
    readonly protocols?: string | Array<string> | undefined
  } | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, makeWebSocket(url, options))

/**
 * Launches a scoped Firefox process with `--remote-debugging-port=0` and
 * returns a connected {@link BidiClient.BidiClient}.
 *
 * @stability experimental
 * @category constructors
 * @since 4.1.6
 */
export const launchBidi: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({
    executablePath: options?.executablePath,
    channel: options?.channel
  })

  const isTempProfile = options?.userDataDir === undefined
  const profileDir = options?.userDataDir !== undefined
    ? options.userDataDir
    : yield* fs.makeTempDirectoryScoped({ prefix: "effect-firefox-" }).pipe(
      Effect.mapError((cause) =>
        InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath,
            description: "Failed to create temporary Firefox profile directory",
            cause
          })
        )
      )
    )

  if (isTempProfile || options?.prefs !== undefined) {
    const mergedPrefs = isTempProfile
      ? { ...DEFAULT_PREFS, ...options?.prefs }
      : options!.prefs!
    yield* fs.writeFileString(InternalFiles.joinPath(profileDir, "user.js"), formatUserJs(mergedPrefs)).pipe(
      Effect.mapError((cause) =>
        InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath,
            description: "Failed to write Firefox user.js preferences",
            cause
          })
        )
      )
    )
  }

  const argv = buildLaunchArgs(profileDir, options)
  const command = ChildProcess.make(executablePath, argv, {
    cwd: options?.cwd,
    env: options?.env,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  })

  const handle = yield* command.pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath,
          description: "Failed to spawn Firefox process",
          cause
        })
      )
    )
  )

  const endpointDeferred = yield* Deferred.make<string, BrowserError.BrowserError>()
  let endpointResolved = false
  const tails: Array<string> = []
  let tailLen = 0
  const stderrTails: Array<string> = []
  let stderrTailLen = 0

  const pushTail = (buf: Array<string>, len: number, line: string): number => {
    buf.push(line)
    let nextLen = len + line.length + 1
    while (nextLen > 2048 && buf.length > 1) {
      nextLen -= buf.shift()!.length + 1
    }
    return nextLen
  }

  const combinedTail = (): string => tails.join("\n").slice(-2048).trim()
  const stderrTail = (): string => stderrTails.join("\n").slice(-2048).trim()

  const linesFrom = (
    source: "stderr" | "stdout",
    stream: Stream.Stream<Uint8Array, unknown>
  ) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => ({ source, line })),
      Stream.catch(() => Stream.empty)
    )

  // Drain stdout and stderr concurrently with per-stream line splitting so chunk boundaries
  // and interleaving across streams cannot split or truncate the advertised BiDi URL.
  yield* Stream.merge(linesFrom("stderr", handle.stderr), linesFrom("stdout", handle.stdout)).pipe(
    Stream.runForEach(({ line, source }) =>
      Effect.suspend(() => {
        if (endpointResolved) return Effect.void
        const trimmed = line.trim()
        if (trimmed.length > 0) {
          tailLen = pushTail(tails, tailLen, trimmed)
          if (source === "stderr") {
            stderrTailLen = pushTail(stderrTails, stderrTailLen, trimmed)
          }
        }
        const match = BIDI_LISTENING_RE.exec(line)
        if (match === null) return Effect.void
        endpointResolved = true
        tails.length = 0
        tailLen = 0
        stderrTails.length = 0
        stderrTailLen = 0
        return Deferred.succeed(endpointDeferred, normalizeBidiEndpoint(match[1])).pipe(Effect.asVoid)
      })
    ),
    Effect.andThen(
      Effect.gen(function*() {
        if (endpointResolved) return
        const exitCode = yield* handle.exitCode.pipe(
          Effect.timeoutOption("1 second"),
          Effect.orElseSucceed(() => Option.none()),
          Effect.map(Option.getOrUndefined)
        )
        const tail = combinedTail()
        const stderr = stderrTail()
        yield* Deferred.fail(
          endpointDeferred,
          InternalErrors.fromReason(
            new BrowserError.LaunchError({
              executablePath,
              exitCode: exitCode !== undefined ? Number(exitCode) : undefined,
              stderr: stderr.length > 0 ? stderr : undefined,
              description: `Firefox exited before advertising a WebDriver BiDi endpoint${
                tail.length > 0 ? `: ${tail}` : ""
              }`
            })
          )
        )
      })
    ),
    Effect.forkScoped
  )

  const wsUrl = yield* Deferred.await(endpointDeferred).pipe(
    Effect.timeoutOrElse({
      duration: options?.launchTimeout ?? "15 seconds",
      orElse: () => {
        const tail = combinedTail()
        const stderr = stderrTail()
        return Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.LaunchError({
              executablePath,
              stderr: stderr.length > 0 ? stderr : undefined,
              description: `Timed out waiting for Firefox WebDriver BiDi endpoint${tail.length > 0 ? `: ${tail}` : ""}`
            })
          )
        )
      }
    })
  )

  return yield* BidiClient.makeWebSocket(wsUrl, {
    openTimeout: options?.openTimeout,
    timeout: options?.bidiTimeout
  }).pipe(InternalBidiErrors.mapBidiError)
})

/**
 * Layer that launches Firefox over WebDriver BiDi and provides
 * {@link BidiClient.BidiClient}.
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
 */
export const layerLaunchBidi = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => Layer.effect(BidiClient.BidiClient, launchBidi(options))

/**
 * Launches a scoped Firefox process over WebDriver BiDi and returns a
 * high-level {@link Browser.Browser}.
 *
 * @stability experimental
 * @category constructors
 * @since 4.1.6
 */
export const launch: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const explicitDownloadsPath = options?.downloadsPath !== undefined
  // Allocate temp downloads dir BEFORE launchBidi so LIFO stops Firefox before removing the directory
  const downloadsPath = explicitDownloadsPath
    ? options.downloadsPath!
    : yield* fs.makeTempDirectoryScoped({ prefix: "effect-firefox-downloads-" }).pipe(
      Effect.mapError((cause) =>
        InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: options?.executablePath,
            description: "Failed to create temporary Firefox downloads directory",
            cause
          })
        )
      )
    )
  const client = yield* launchBidi(options)
  return yield* InternalBidiBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    capabilities: options?.capabilities,
    downloadsPath,
    explicitDownloadsPath,
    fs
  }).pipe(Effect.provideService(BidiClient.BidiClient, client))
})

/**
 * Layer that launches Firefox over WebDriver BiDi and provides
 * {@link Browser.Browser}.
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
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
 * Firefox processes over WebDriver BiDi.
 *
 * @see {@link layerLaunch} for a single unpooled {@link Browser.Browser} layer
 *
 * @stability experimental
 * @category layers
 * @since 4.1.6
 */
export const layerPool = (
  options?: (LaunchOptions & BrowserPool.PoolOptions) | undefined
): Layer.Layer<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> =>
  BrowserPool.layer({
    acquire: launch(options),
    min: options?.min,
    max: options?.max,
    maxPagesPerBrowser: options?.maxPagesPerBrowser,
    timeToLive: options?.timeToLive,
    timeToLiveStrategy: options?.timeToLiveStrategy,
    targetUtilization: options?.targetUtilization,
    defaultContext: options?.defaultContext
  })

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
 * @since 4.1.6
 */
export const bidi: Effect.Effect<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  Browser.Browser
> = Effect.flatMap(Browser.Browser, (browser) => {
  const client = InternalDrivers.getBrowserDriver(browser).bidiClient
  return client !== undefined
    ? Effect.succeed(client)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "bidi",
          description: "BiDi client is not available on this browser backend"
        })
      )
    )
})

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
 * @since 4.1.6
 */
export const bidiContext: Effect.Effect<
  BrowsingContext.BrowsingContext,
  BrowserError.BrowserError,
  Frame.Frame
> = Effect.flatMap(Frame.Frame, (frame) => {
  const ctx = InternalDrivers.getFrameDriver(frame).bidiContext
  return ctx !== undefined
    ? Effect.succeed(ctx)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "bidiContext",
          description: "BiDi browsing context is not available on this frame backend"
        })
      )
    )
})

/**
 * Sends a typed W3C WebDriver BiDi {@link Bidi.Command} over the underlying
 * {@link BidiClient.BidiClient} reachable from the ambient {@link Frame.Frame}
 * service in context, mapping protocol or transport failures to
 * {@link BrowserError.BrowserError}.
 *
 * **Details**
 *
 * Requires {@link Frame.Frame} (matching `Chromium.send`) so raw BiDi commands
 * can be sent inside `BrowserPool.withPage`, `Page.withIsolated`, and
 * `Frame.within` without needing {@link Browser.Browser} in context. Preserves
 * the exact parameter requirement and result typing of
 * {@link BidiClient.BidiClient.send}. Fails with
 * {@link BrowserError.UnsupportedError} when run against a non-BiDi backend.
 *
 * **Gotchas**
 *
 * Unlike CDP sessions, WebDriver BiDi commands are dispatched on the root
 * `BidiClient` and are not implicitly scoped to the ambient frame; commands
 * that target a specific browsing context must pass `yield* Firefox.bidiContext`
 * explicitly in their parameters.
 *
 * @see {@link bidiContext} for reading the ambient frame's BiDi browsing context ID
 * @see {@link bidi} for reading the browser's root `BidiClient`
 *
 * @stability experimental
 * @category accessors
 * @since 4.1.6
 */
export const send = <Method extends string, Params, Result>(
  command: Bidi.Command<Method, Params, Result>,
  ...args: BidiClient.CommandArgs<Params>
): Effect.Effect<Result, BrowserError.BrowserError, Frame.Frame> =>
  Effect.flatMap(Frame.Frame, (frame) => {
    const client = InternalDrivers.getFrameDriver(frame).bidiClient
    return client !== undefined
      ? client.send(command, ...args).pipe(InternalBidiErrors.mapBidiError)
      : Effect.fail(
        InternalErrors.fromReason(
          new BrowserError.UnsupportedError({
            feature: "bidi",
            description: "BiDi client is not available on this frame backend"
          })
        )
      )
  })
