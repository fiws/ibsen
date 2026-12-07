import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as main from "@kurogo/cdp-generator/main"
import { Cause, Effect, Exit, FileSystem, Layer, Path, Ref, Runtime, Stdio, Stream } from "effect"
import { CliOutput } from "effect/cli"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { HttpClientRequest } from "effect/http"
import { ChildProcess } from "effect/process"
import { TestConsole } from "effect/testing"
import { fileURLToPath } from "node:url"

const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url))

const sampleProtocol = {
  version: { major: "1", minor: "3" },
  domains: [
    {
      domain: "Page",
      types: [{ id: "FrameId", type: "string" }],
      commands: [
        {
          name: "navigate",
          parameters: [{ name: "url", type: "string" }],
          returns: [{ name: "frameId", $ref: "FrameId" }]
        }
      ],
      events: [
        { name: "loadEventFired", parameters: [{ name: "timestamp", type: "number" }] }
      ]
    }
  ]
}

const mockHttpClient = (body: unknown = sampleProtocol): HttpClient.HttpClient =>
  HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      )
    )
  )

/** The process exit code `NodeRuntime.runMain` would use for `exit`. */
const exitCode = (exit: Exit.Exit<void, unknown>): number =>
  Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause))

const runCli = Effect.fnUntraced(function*(
  args: ReadonlyArray<string>,
  httpClient: HttpClient.HttpClient = mockHttpClient()
) {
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
        Stdio.layerTest({ args: Effect.succeed(args) }),
        Layer.succeed(HttpClient.HttpClient, httpClient)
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

describe("cdpgen CLI", () => {
  it.effect("generates modules from --input and validates freshness with --check", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cdpgen-test-" })
      const specPath = path.join(tmpDir, "protocol.json")
      const outDir = path.join(tmpDir, "generated")

      yield* fs.writeFileString(specPath, JSON.stringify(sampleProtocol))

      const writeRes = yield* runCli(["--input", specPath, "--out", outDir, "--import-extension", "ts"])
      assert.strictEqual(writeRes.exitCode, 0)
      assert.include(writeRes.stdout, "created Page.ts")
      assert.include(writeRes.stdout, "created index.ts")

      const pageSource = yield* fs.readFileString(path.join(outDir, "Page.ts"))
      assert.include(pageSource, `export const navigate`)
      assert.include(pageSource, `export const loadEventFired`)

      const barrelSource = yield* fs.readFileString(path.join(outDir, "index.ts"))
      assert.include(barrelSource, `export * as Page from "./Page.ts"`)

      // --check exits 0 when files match.
      const checkOk = yield* runCli(["--input", specPath, "--out", outDir, "--import-extension", "ts", "--check"])
      assert.strictEqual(checkOk.exitCode, 0)
      assert.strictEqual(checkOk.stdout, "")

      // Mutating a generated file causes --check to exit 1 and list the stale file.
      yield* fs.writeFileString(path.join(outDir, "Page.ts"), "// stale\n")
      const checkStale = yield* runCli(["--input", specPath, "--out", outDir, "--import-extension", "ts", "--check"])
      assert.strictEqual(checkStale.exitCode, 1)
      assert.include(checkStale.stdout, "out of date Page.ts")
      assert.include(checkStale.stderr, "1 generated file is out of date.")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("fetches live /json/protocol when given --url", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cdpgen-url-" })
      const outDir = path.join(tmpDir, "generated")

      const seenUrls = yield* Ref.make<ReadonlyArray<string>>([])
      const http = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
        Ref.update(seenUrls, (all) => [...all, request.url]).pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(sampleProtocol), {
                status: 200,
                headers: { "content-type": "application/json" }
              })
            )
          )
        )
      )

      const res = yield* runCli(["--url", "http://127.0.0.1:9222", "--domains", "Page", "--out", outDir], http)
      assert.strictEqual(res.exitCode, 0)
      assert.deepStrictEqual(yield* Ref.get(seenUrls), ["http://127.0.0.1:9222/json/protocol"])
      assert.isTrue(yield* fs.exists(path.join(outDir, "Page.ts")))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("exits with code 2 when neither --input nor --url is supplied or --domains is empty", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cdpgen-usage-" })
      const res = yield* runCli(["--out", tmpDir])
      assert.strictEqual(res.exitCode, 2)

      const missingSpec = path.join(tmpDir, "does-not-exist.json")
      const emptyDomains = yield* runCli(["--input", missingSpec, "--domains", " , ", "--out", tmpDir])
      assert.strictEqual(emptyDomains.exitCode, 2)
      assert.include(emptyDomains.stderr, "--domains must contain at least one domain name.")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("supports --cdp-import and surfaces non-NotFound read errors", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cdpgen-import-" })
      const specPath = path.join(tmpDir, "protocol.json")
      const outDir = path.join(tmpDir, "out")
      yield* fs.writeFileString(specPath, JSON.stringify(sampleProtocol))

      const res = yield* runCli(["--input", specPath, "--out", outDir, "--cdp-import", "../cdp/Cdp.ts"])
      assert.strictEqual(res.exitCode, 0)
      assert.include(yield* fs.readFileString(path.join(outDir, "Page.ts")), `import * as Cdp from "../cdp/Cdp.ts"`)

      const badOutDir = path.join(tmpDir, "bad-out")
      yield* fs.makeDirectory(path.join(badOutDir, "Page.ts"), { recursive: true })
      const checkErr = yield* runCli(["--input", specPath, "--out", badOutDir, "--check"])
      assert.strictEqual(checkErr.exitCode, 1)
      assert.include(checkErr.stderr, "Failed to read")

      const writeErr = yield* runCli(["--input", specPath, "--out", badOutDir])
      assert.strictEqual(writeErr.exitCode, 1)
      assert.include(writeErr.stderr, "Failed to read")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("bin entrypoint executes end-to-end as a Node subprocess", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cdpgen-bin-" })
      const specPath = path.join(tmpDir, "protocol.json")
      const outDir = path.join(tmpDir, "out")
      yield* fs.writeFileString(specPath, JSON.stringify(sampleProtocol))

      const res = yield* runBin(["--input", specPath, "--out", outDir])
      assert.strictEqual(res.exitCode, 0)
      assert.include(res.stdout, "created Page.ts")
      assert.isTrue(yield* fs.exists(path.join(outDir, "Page.ts")))
      assert.isTrue(yield* fs.exists(path.join(outDir, "index.ts")))
    }).pipe(Effect.provide(NodeServices.layer)))
})
