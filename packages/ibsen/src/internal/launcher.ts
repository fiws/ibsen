import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as BrowserError from "../BrowserError.ts"
import * as InternalErrors from "./errors.ts"

const envCandidatePaths = (keys: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const out: Array<string> = []
    for (const key of keys) {
      const value = yield* Config.option(Config.String(key)).pipe(
        Effect.orElseSucceed(() => Option.none<string>())
      )
      if (Option.isSome(value) && value.value.length > 0) {
        out.push(value.value)
      }
    }
    return out
  })

/** @internal */
export const resolveExecutable = <Channel extends string>(config: {
  readonly browserName: string
  readonly envKeys: ReadonlyArray<string>
  readonly defaultEnvKey: string
  readonly channelCandidates: Readonly<Record<Channel, ReadonlyArray<string>>>
  readonly defaultChannels: ReadonlyArray<Channel>
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem

    if (config.executablePath !== undefined) {
      const exists = yield* fs.exists(config.executablePath).pipe(Effect.orElseSucceed(() => false))
      if (!exists) {
        return yield* InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: config.executablePath,
            description: `Configured ${config.browserName} executable path does not exist`
          })
        )
      }
      return config.executablePath
    }

    const candidates: Array<string> = config.channel !== undefined
      ? [...config.channelCandidates[config.channel]]
      : [
        ...(yield* envCandidatePaths(config.envKeys)),
        ...config.defaultChannels.flatMap((channel) => config.channelCandidates[channel])
      ]

    for (const candidate of candidates) {
      const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
      if (exists) return candidate
    }

    return yield* InternalErrors.fromReason(
      new BrowserError.LaunchError({
        description:
          `Could not locate a ${config.browserName} executable; pass executablePath or set ${config.defaultEnvKey}`
      })
    )
  })
