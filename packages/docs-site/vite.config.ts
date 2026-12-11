import { plugin as htmlServer } from "effect/ui/html/HtmlServerVite"
import * as path from "node:path"
import { defineConfig } from "vite"
import { docsPlugin } from "./vite/docsPlugin.ts"
import { tinybrowserWasmPlugin } from "./vite/tinybrowserWasmPlugin.ts"

const repoRoot = path.resolve(import.meta.dirname, "../..")

export default defineConfig(({ command }) => {
  const base = process.env.DOCS_BASE ?? (command === "build" ? "/" : "/")
  return {
    base,
    plugins: [
      docsPlugin(repoRoot),
      tinybrowserWasmPlugin(),
      htmlServer({
        entry: "/src/entry.server.ts",
        origin: process.env.DOCS_ORIGIN ?? "https://fiws.github.io"
      })
    ]
  }
})
