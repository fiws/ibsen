/**
 * Verifies that every checked-in module under `packages/kurogo/src/cdp-protocol`
 * matches the exact output of `@kurogo/cdp-generator` for the pinned
 * `devtools-protocol` dependency. Run `pnpm codegen:cdp` to update after
 * bumping `devtools-protocol`.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Generator from "@kurogo/cdp-generator/Generator"
import * as Protocol from "@kurogo/cdp-generator/Protocol"
import { Effect, FileSystem, Path, Result } from "effect"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

describe("CDP protocol bootstrap", () => {
  it.effect("checked-in protocol modules match cdpgen output for pinned devtools-protocol", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const pkgRoot = path.resolve(import.meta.dirname, "../..")
      const srcDir = path.join(pkgRoot, "src/cdp-protocol")

      const browserRaw = JSON.parse(
        yield* fs.readFileString(require.resolve("devtools-protocol/json/browser_protocol.json"))
      )
      const jsRaw = JSON.parse(
        yield* fs.readFileString(require.resolve("devtools-protocol/json/js_protocol.json"))
      )

      const browserSpec = Result.getOrThrow(Protocol.decodeProtocolSpec(browserRaw))
      const jsSpec = Result.getOrThrow(Protocol.decodeProtocolSpec(jsRaw))
      const generated = Result.getOrThrow(
        Generator.generate([browserSpec, jsSpec], { importExtension: "ts", cdpImport: "../cdp/Cdp.ts" })
      )

      const actualEntries = (yield* fs.readDirectory(srcDir)).filter((name) => name.endsWith(".ts")).sort()
      const expectedEntries = generated.map((file) => file.name).sort()
      assert.deepStrictEqual(actualEntries, expectedEntries)

      for (const file of generated) {
        const current = yield* fs.readFileString(path.join(srcDir, file.name))
        assert.strictEqual(
          current,
          file.content,
          `${file.name} is out of date; run pnpm codegen:cdp`
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)))
})
