import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as main from "@kurogo/bidi-generator/main"
import { Cause, Effect, Exit, FileSystem, Layer, Path, Runtime, Stdio, Stream } from "effect"
import { CliOutput } from "effect/cli"
import { ChildProcess } from "effect/process"
import { TestConsole } from "effect/testing"
import { fileURLToPath } from "node:url"

const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url))

const sampleCddl = `
EmptyParams = { Extensible }
EmptyResult = { Extensible }
Extensible = (*text => any)
SessionCommand = (session.Status)
session.Status = (method: "session.status", params: EmptyParams)
session.StatusResult = { ready: bool, message: text }
`

const sampleSpecHtml = `
<!doctype html>
<html>
  <body>
    <pre data-cddl-module="remote-cddl" class="highlight cddl">
      EmptyParams = { Extensible }
      Extensible = (*text =&gt; any)
      SessionCommand = (session.Status)
      session.Status = (method: "session.status", params: EmptyParams)
    </pre>
    <pre class="cddl" data-cddl-module="local-cddl">
      session.StatusResult = { ready: bool, message: text }
    </pre>
  </body>
</html>
`

const exitCode = (exit: Exit.Exit<void, unknown>): number =>
  Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause))

const runCli = Effect.fnUntraced(function*(args: ReadonlyArray<string>) {
  return yield* Effect.gen(function*() {
    const exit = yield* Effect.exit(main.run)
    const stdout = (yield* TestConsole.logLines).map(String).join("\n")
    const stderr = (yield* TestConsole.errorLines).map(String).join("\n")
    return { exit, exitCode: exitCode(exit), stdout, stderr } as const
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(TestConsole.layer),
        CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
        NodeServices.layer,
        Stdio.layerTest({ args: Effect.succeed(args) })
      )
    )
  )
})

const runBin = Effect.fnUntraced(function*(args: ReadonlyArray<string>) {
  const handle = yield* ChildProcess.make("node", [binPath, ...args])
  return yield* Effect.all({
    exitCode: handle.exitCode,
    stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
    stderr: Stream.mkString(Stream.decodeText(handle.stderr))
  }, { concurrency: "unbounded" })
})

describe("bidigen CLI", () => {
  it.effect("generates modules from --input and validates freshness with --check", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bidigen-test-" })
      const cddlPath = path.join(tmpDir, "spec.cddl")
      const outDir = path.join(tmpDir, "generated")

      yield* fs.writeFileString(cddlPath, sampleCddl)

      const writeRes = yield* runCli(["--input", cddlPath, "--out", outDir, "--import-extension", "ts"])
      assert.strictEqual(writeRes.exitCode, 0)
      assert.include(writeRes.stdout, "created Session.ts")
      assert.include(writeRes.stdout, "created index.ts")

      const sessionSource = yield* fs.readFileString(path.join(outDir, "Session.ts"))
      assert.include(sessionSource, "export const status")

      const checkOk = yield* runCli(["--input", cddlPath, "--out", outDir, "--import-extension", "ts", "--check"])
      assert.strictEqual(checkOk.exitCode, 0)
      assert.strictEqual(checkOk.stdout, "")

      yield* fs.writeFileString(path.join(outDir, "Session.ts"), "// stale\n")
      const checkStale = yield* runCli(["--input", cddlPath, "--out", outDir, "--import-extension", "ts", "--check"])
      assert.strictEqual(checkStale.exitCode, 1)
      assert.include(checkStale.stdout, "out of date Session.ts")
      assert.include(checkStale.stderr, "1 generated file is out of date.")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("extracts CDDL from --spec and fails when a spec contains no CDDL blocks", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bidigen-spec-" })
      const specPath = path.join(tmpDir, "index.html")
      const emptySpecPath = path.join(tmpDir, "empty.html")
      const outDir = path.join(tmpDir, "out")

      yield* fs.writeFileString(specPath, sampleSpecHtml)
      yield* fs.writeFileString(emptySpecPath, "<html><body>No CDDL here</body></html>")

      const ok = yield* runCli(["--spec", specPath, "--out", outDir])
      assert.strictEqual(ok.exitCode, 0)
      assert.include(ok.stdout, "created Session.ts")

      const empty = yield* runCli(["--spec", emptySpecPath, "--out", outDir])
      assert.strictEqual(empty.exitCode, 1)
      assert.include(empty.stderr, "No CDDL blocks found")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("exits with code 2 on missing inputs or empty --modules, supports --bidi-import, and surfaces non-NotFound read errors", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bidigen-bin-" })
      const cddlPath = path.join(tmpDir, "spec.cddl")
      const outDir = path.join(tmpDir, "out")
      yield* fs.writeFileString(cddlPath, sampleCddl)

      const missing = yield* runCli(["--out", outDir])
      assert.strictEqual(missing.exitCode, 2)

      const missingSpec = path.join(tmpDir, "does-not-exist.cddl")
      const emptyModules = yield* runCli(["--input", missingSpec, "--modules", " , ", "--out", outDir])
      assert.strictEqual(emptyModules.exitCode, 2)
      assert.include(emptyModules.stderr, "--modules must contain at least one module name.")

      const customImport = yield* runCli(["--input", cddlPath, "--out", outDir, "--bidi-import", "../bidi/Bidi.ts"])
      assert.strictEqual(customImport.exitCode, 0)
      assert.include(
        yield* fs.readFileString(path.join(outDir, "Session.ts")),
        `import * as Bidi from "../bidi/Bidi.ts"`
      )

      const badOutDir = path.join(tmpDir, "bad-out")
      yield* fs.makeDirectory(path.join(badOutDir, "Session.ts"), { recursive: true })
      const checkErr = yield* runCli(["--input", cddlPath, "--out", badOutDir, "--check"])
      assert.strictEqual(checkErr.exitCode, 1)
      assert.include(checkErr.stderr, "Failed to read")

      const writeErr = yield* runCli(["--input", cddlPath, "--out", badOutDir])
      assert.strictEqual(writeErr.exitCode, 1)
      assert.include(writeErr.stderr, "Failed to read")

      const help = yield* runBin(["--help"])
      assert.strictEqual(help.exitCode, 0)
      assert.include(help.stdout, "bidigen")
    }).pipe(Effect.provide(NodeServices.layer)))
})
