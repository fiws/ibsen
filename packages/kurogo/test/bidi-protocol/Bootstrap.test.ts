/**
 * Verifies that every checked-in module under `packages/kurogo/src/bidi-protocol`
 * matches the exact output of `@kurogo/bidi-generator` for the vendored W3C
 * CDDL snapshots under `packages/kurogo/spec/`. Run `pnpm codegen:bidi`
 * to update after bumping any vendored spec file.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Generator from "@kurogo/bidi-generator/Generator"
import { Effect, FileSystem, Path, Result } from "effect"

const SPEC_FILES = [
  "spec/webdriver-bidi-remote.cddl",
  "spec/webdriver-bidi-local.cddl",
  "spec/permissions-remote.cddl",
  "spec/permissions-local.cddl"
] as const

describe("BiDi protocol bootstrap", () => {
  it.effect("checked-in protocol modules match bidigen output for vendored W3C CDDL specs", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const pkgRoot = path.resolve(import.meta.dirname, "../..")
      const srcDir = path.join(pkgRoot, "src/bidi-protocol")

      const sources: Array<string> = []
      for (const rel of SPEC_FILES) {
        sources.push(yield* fs.readFileString(path.join(pkgRoot, rel)))
      }

      const generated = Result.getOrThrow(
        Generator.generate(sources, { importExtension: "ts", bidiImport: "../bidi/Bidi.ts" })
      )

      const actualEntries = (yield* fs.readDirectory(srcDir)).filter((name) => name.endsWith(".ts")).sort()
      const expectedEntries = generated.map((file) => file.name).sort()
      assert.deepStrictEqual(actualEntries, expectedEntries)

      for (const file of generated) {
        const current = yield* fs.readFileString(path.join(srcDir, file.name))
        assert.strictEqual(
          current,
          file.content,
          `${file.name} is out of date; run pnpm codegen:bidi`
        )
      }
    }).pipe(Effect.provide(NodeServices.layer)))
})
