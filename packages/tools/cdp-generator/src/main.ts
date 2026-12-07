/**
 * The `cdpgen` command-line program.
 *
 * Reads Chrome DevTools Protocol JSON specifications from local `--input` files
 * and/or a live Chromium `--url` (`/json/protocol`), generates per-domain
 * `kurogo/cdp` modules via {@link Generator.generate}, and writes them to
 * `--out` (or verifies freshness with `--check`).
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Runtime from "effect/Runtime"
import * as CdpDiscovery from "kurogo/cdp/CdpDiscovery"
import * as Generator from "./Generator.ts"
import * as Protocol from "./Protocol.ts"

/**
 * Input reading, protocol decoding, generation, or filesystem failure.
 * Exits with code `1`.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class CdpGeneratorCliError extends Data.TaggedError("CdpGeneratorCliError")<{
  readonly message: string
}> {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const inputFlag = Flag.String("input").pipe(
  Flag.withAlias("i"),
  Flag.withDescription(
    "Path to a CDP protocol JSON file (repeatable, e.g. browser_protocol.json and js_protocol.json)"
  ),
  Flag.between(0, 32)
)

const urlFlag = Flag.String("url").pipe(
  Flag.withAlias("u"),
  Flag.withDescription("Base debugging endpoint URL (e.g. http://127.0.0.1:9222) to fetch /json/protocol from"),
  Flag.optional
)

const outFlag = Flag.String("out").pipe(
  Flag.withAlias("o"),
  Flag.withDescription("Output directory for generated TypeScript modules")
)

const domainsFlag = Flag.String("domains").pipe(
  Flag.withAlias("d"),
  Flag.withDescription("Comma-separated list of CDP domains to generate (default: all domains)"),
  Flag.optional
)

const importExtensionFlag = Flag.Literals("import-extension", ["js", "ts", "none"]).pipe(
  Flag.withDescription("Extension used in relative imports between generated modules (default: js)"),
  Flag.withDefault("js" as const)
)

const cdpImportFlag = Flag.String("cdp-import").pipe(
  Flag.withDescription("Module specifier used to import Cdp in generated modules (default: kurogo/cdp/Cdp)"),
  Flag.optional
)

const noExperimentalFlag = Flag.Boolean("no-experimental").pipe(
  Flag.withDescription("Exclude experimental domains, commands, events, and fields"),
  Flag.withDefault(false)
)

const noBarrelFlag = Flag.Boolean("no-barrel").pipe(
  Flag.withDescription("Skip generating an index.ts barrel file"),
  Flag.withDefault(false)
)

const checkFlag = Flag.Boolean("check").pipe(
  Flag.withDescription("Write nothing; exit 1 if any generated file is missing or out of date"),
  Flag.withDefault(false)
)

const normalizeDiscoveryBase = (rawUrl: string): string =>
  rawUrl.replace(/\/json\/protocol\/?$/, "").replace(/\/+$/, "")

const loadInputFile = Effect.fnUntraced(function*(filePath: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(filePath).pipe(
    Effect.mapError((error) => new CdpGeneratorCliError({ message: `Failed to read "${filePath}": ${error.message}` }))
  )
  const parsed: unknown = yield* Effect.try({
    try: () => JSON.parse(text),
    catch: (error) =>
      new CdpGeneratorCliError({
        message: `Invalid JSON in "${filePath}": ${error instanceof Error ? error.message : String(error)}`
      })
  })
  return yield* Effect.fromResult(Protocol.decodeProtocolSpec(parsed)).pipe(
    Effect.mapError((error) =>
      new CdpGeneratorCliError({ message: `Invalid CDP protocol JSON in "${filePath}": ${error.message}` })
    )
  )
})

const loadRemoteSpec = Effect.fnUntraced(function*(rawUrl: string) {
  const baseUrl = normalizeDiscoveryBase(rawUrl)
  const raw = yield* CdpDiscovery.getProtocol(baseUrl).pipe(
    Effect.mapError((error) =>
      new CdpGeneratorCliError({ message: `Failed to fetch /json/protocol from "${baseUrl}": ${error.message}` })
    )
  )
  return yield* Effect.fromResult(Protocol.decodeProtocolSpec(raw)).pipe(
    Effect.mapError((error) =>
      new CdpGeneratorCliError({
        message: `Invalid CDP protocol JSON from "${baseUrl}/json/protocol": ${error.message}`
      })
    )
  )
})

const readOptionalFile = (
  fs: FileSystem.FileSystem,
  target: string
): Effect.Effect<string | undefined, CdpGeneratorCliError> =>
  fs.readFileString(target).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(undefined)
        : Effect.fail(new CdpGeneratorCliError({ message: `Failed to read "${target}": ${error.message}` }))
    )
  )

const root = Command.make("cdpgen", {
  input: inputFlag,
  url: urlFlag,
  out: outFlag,
  domains: domainsFlag,
  importExtension: importExtensionFlag,
  cdpImport: cdpImportFlag,
  noExperimental: noExperimentalFlag,
  noBarrel: noBarrelFlag,
  check: checkFlag
}).pipe(
  Command.withDescription("Generate typed kurogo/cdp modules from Chrome DevTools Protocol JSON specifications."),
  Command.withHandler(Effect.fnUntraced(function*(flags) {
    if (flags.input.length === 0 && Option.isNone(flags.url)) {
      return yield* new CliError.UserError({
        cause: "Provide at least one --input <file> or --url <endpoint>."
      })
    }

    const domains = Option.isSome(flags.domains)
      ? flags.domains.value.split(",").map((d) => d.trim()).filter((d) => d.length > 0)
      : undefined
    if (domains !== undefined && domains.length === 0) {
      return yield* new CliError.UserError({
        cause: "--domains must contain at least one domain name."
      })
    }

    const specs: Array<Protocol.ProtocolSpec> = []
    for (const filePath of flags.input) {
      specs.push(yield* loadInputFile(filePath))
    }
    if (Option.isSome(flags.url)) {
      specs.push(yield* loadRemoteSpec(flags.url.value))
    }

    const generated = yield* Effect.fromResult(Generator.generate(specs, {
      domains,
      importExtension: flags.importExtension,
      cdpImport: Option.getOrUndefined(flags.cdpImport),
      includeExperimental: !flags.noExperimental,
      barrel: !flags.noBarrel
    })).pipe(
      Effect.mapError((error) => new CdpGeneratorCliError({ message: error.message }))
    )

    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const outDir = path.resolve(flags.out)

    if (flags.check) {
      const stale: Array<string> = []
      for (const file of generated) {
        const target = path.join(outDir, file.name)
        const existing = yield* readOptionalFile(fs, target)
        if (existing !== file.content) {
          stale.push(file.name)
        }
      }
      if (stale.length > 0) {
        for (const name of stale) {
          yield* Console.log(`out of date ${name}`)
        }
        return yield* new CdpGeneratorCliError({
          message: `${stale.length} generated ${stale.length === 1 ? "file is" : "files are"} out of date.`
        })
      }
      return
    }

    yield* fs.makeDirectory(outDir, { recursive: true }).pipe(
      Effect.mapError((error) =>
        new CdpGeneratorCliError({ message: `Failed to create output directory "${outDir}": ${error.message}` })
      )
    )

    for (const file of generated) {
      const target = path.join(outDir, file.name)
      const existing = yield* readOptionalFile(fs, target)
      if (existing === file.content) continue
      yield* fs.writeFileString(target, file.content).pipe(
        Effect.mapError((error) =>
          new CdpGeneratorCliError({ message: `Failed to write "${target}": ${error.message}` })
        )
      )
      yield* Console.log(`${existing === undefined ? "created" : "updated"} ${file.name}`)
    }
  }))
)

/**
 * Runs the `cdpgen` command-line program.
 *
 * **Details**
 *
 * Invalid CLI usage exits with code `2`; input, generation, or `--check`
 * failures exit with code `1`.
 *
 * @stability experimental
 * @category running
 * @since 0.1.0
 */
export const run: Effect.Effect<
  void,
  CliError.CliError | CdpGeneratorCliError,
  Command.Environment | HttpClient.HttpClient
> = Command.run(root, { version: "0.0.0" }).pipe(
  Effect.mapError((error) =>
    CliError.isCliError(error) && Runtime.getErrorExitCode(error) !== 0
      ? Object.assign(error, { [Runtime.errorExitCode]: 2 })
      : error
  ),
  Effect.tapError((error) => CliError.isCliError(error) ? Effect.void : Console.error(error.message))
)
