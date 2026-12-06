/**
 * The `bidigen` command-line program.
 *
 * Reads W3C WebDriver BiDi CDDL files from `--input` (and/or Bikeshed/HTML
 * specs via `--spec`), generates per-module `ibsen/bidi` TypeScript files via
 * {@link Generator.generate}, and writes them to `--out` (or verifies freshness
 * with `--check`).
 *
 * @stability experimental
 * @since 4.1.6
 */
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Runtime from "effect/Runtime"
import * as Cddl from "./Cddl.ts"
import * as Generator from "./Generator.ts"

/**
 * Input reading, CDDL parsing, generation, or filesystem failure.
 * Exits with code `1`.
 *
 * @stability experimental
 * @category errors
 * @since 4.1.6
 */
export class BidiGeneratorCliError extends Data.TaggedError("BidiGeneratorCliError")<{
  readonly message: string
}> {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const inputFlag = Flag.String("input").pipe(
  Flag.withAlias("i"),
  Flag.withDescription("Path to a WebDriver BiDi .cddl file (repeatable)"),
  Flag.between(0, 32)
)

const specFlag = Flag.String("spec").pipe(
  Flag.withAlias("s"),
  Flag.withDescription("Path to a W3C Bikeshed (.bs) or HTML (.html) spec to extract CDDL blocks from (repeatable)"),
  Flag.between(0, 16)
)

const outFlag = Flag.String("out").pipe(
  Flag.withAlias("o"),
  Flag.withDescription("Output directory for generated TypeScript modules")
)

const modulesFlag = Flag.String("modules").pipe(
  Flag.withAlias("m"),
  Flag.withDescription("Comma-separated list of BiDi modules to generate (default: all modules)"),
  Flag.optional
)

const importExtensionFlag = Flag.Literals("import-extension", ["js", "ts", "none"]).pipe(
  Flag.withDescription("Extension used in relative imports between generated modules (default: js)"),
  Flag.withDefault("js" as const)
)

const bidiImportFlag = Flag.String("bidi-import").pipe(
  Flag.withDescription("Module specifier used to import Bidi in generated modules (default: ibsen/bidi/Bidi)"),
  Flag.optional
)

const noBarrelFlag = Flag.Boolean("no-barrel").pipe(
  Flag.withDescription("Skip generating an index.ts barrel file"),
  Flag.withDefault(false)
)

const checkFlag = Flag.Boolean("check").pipe(
  Flag.withDescription("Write nothing; exit 1 if any generated file is missing or out of date"),
  Flag.withDefault(false)
)

const root = Command.make("bidigen", {
  input: inputFlag,
  spec: specFlag,
  out: outFlag,
  modules: modulesFlag,
  importExtension: importExtensionFlag,
  bidiImport: bidiImportFlag,
  noBarrel: noBarrelFlag,
  check: checkFlag
}).pipe(
  Command.withDescription("Generate typed ibsen/bidi modules from W3C WebDriver BiDi CDDL specifications."),
  Command.withHandler(Effect.fnUntraced(function*(flags) {
    if (flags.input.length === 0 && flags.spec.length === 0) {
      return yield* new CliError.UserError({
        cause: "Provide at least one --input <file.cddl> or --spec <file.bs|html>."
      })
    }

    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sources: Array<string> = []

    for (const filePath of flags.input) {
      const text = yield* fs.readFileString(filePath).pipe(
        Effect.mapError((error) =>
          new BidiGeneratorCliError({ message: `Failed to read "${filePath}": ${error.message}` })
        )
      )
      sources.push(text)
    }

    for (const specPath of flags.spec) {
      const text = yield* fs.readFileString(specPath).pipe(
        Effect.mapError((error) =>
          new BidiGeneratorCliError({ message: `Failed to read "${specPath}": ${error.message}` })
        )
      )
      const extracted = Cddl.extractFromSpec(text)
      const blocks = Object.values(extracted)
      if (blocks.length === 0) {
        return yield* new BidiGeneratorCliError({
          message: `No CDDL blocks found in spec "${specPath}"`
        })
      }
      for (const content of blocks) {
        sources.push(content)
      }
    }

    const modules = Option.isSome(flags.modules)
      ? flags.modules.value.split(",").map((m) => m.trim()).filter((m) => m.length > 0)
      : undefined

    const generated = yield* Effect.fromResult(Generator.generate(sources, {
      modules,
      importExtension: flags.importExtension,
      bidiImport: Option.getOrUndefined(flags.bidiImport),
      barrel: !flags.noBarrel
    })).pipe(
      Effect.mapError((error) => new BidiGeneratorCliError({ message: error.message }))
    )

    const outDir = path.resolve(flags.out)

    if (flags.check) {
      const stale: Array<string> = []
      for (const file of generated) {
        const target = path.join(outDir, file.name)
        const existing = yield* fs.readFileString(target).pipe(Effect.orElseSucceed(() => undefined))
        if (existing !== file.content) {
          stale.push(file.name)
        }
      }
      if (stale.length > 0) {
        for (const name of stale) {
          yield* Console.log(`out of date ${name}`)
        }
        return yield* new BidiGeneratorCliError({
          message: `${stale.length} generated ${stale.length === 1 ? "file is" : "files are"} out of date.`
        })
      }
      return
    }

    yield* fs.makeDirectory(outDir, { recursive: true }).pipe(
      Effect.mapError((error) =>
        new BidiGeneratorCliError({ message: `Failed to create output directory "${outDir}": ${error.message}` })
      )
    )

    for (const file of generated) {
      const target = path.join(outDir, file.name)
      const existing = yield* fs.readFileString(target).pipe(Effect.orElseSucceed(() => undefined))
      if (existing === file.content) continue
      yield* fs.writeFileString(target, file.content).pipe(
        Effect.mapError((error) =>
          new BidiGeneratorCliError({ message: `Failed to write "${target}": ${error.message}` })
        )
      )
      yield* Console.log(`${existing === undefined ? "created" : "updated"} ${file.name}`)
    }
  }))
)

const withCliExitCodes = <R>(
  effect: Effect.Effect<void, CliError.CliError | BidiGeneratorCliError, R>
): Effect.Effect<void, CliError.CliError | BidiGeneratorCliError, R> =>
  effect.pipe(
    Effect.mapError((error) =>
      CliError.isCliError(error) && Runtime.getErrorExitCode(error) !== 0
        ? Object.assign(error, { [Runtime.errorExitCode]: 2 })
        : error
    ),
    Effect.tapError((error) => CliError.isCliError(error) ? Effect.void : Console.error(error.message))
  )

/**
 * Runs the `bidigen` CLI with the given argv slice (defaults to `process.argv`).
 *
 * @stability experimental
 * @category running
 * @since 4.1.6
 */
export const runWith = (argv: ReadonlyArray<string>): Effect.Effect<
  void,
  CliError.CliError | BidiGeneratorCliError,
  Command.Environment
> => withCliExitCodes(Command.runWith(root, { version: "0.0.0" })(argv))

/**
 * Runs the `bidigen` CLI using `process.argv`.
 *
 * @stability experimental
 * @category running
 * @since 4.1.6
 */
export const run: Effect.Effect<
  void,
  CliError.CliError | BidiGeneratorCliError,
  Command.Environment
> = withCliExitCodes(Command.run(root, { version: "0.0.0" }))
