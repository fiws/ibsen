import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import type { Plugin } from "vite"

const WASM_FILES = [
  "tinybrowser.core.wasm",
  "tinybrowser.core2.wasm",
  "tinybrowser.core3.wasm"
] as const

const resolveWasmDir = (): string => {
  const req = createRequire(import.meta.url)
  const corePath = req.resolve("@tinybrowser/wasm/core.wasm")
  return path.dirname(corePath)
}

export const tinybrowserWasmPlugin = (): Plugin => {
  const wasmDir = resolveWasmDir()
  let base = "/"
  let outDir = "dist"

  const serveWasmMiddleware = (reqUrl: string | undefined): string | null => {
    if (!reqUrl) return null
    const pathname = reqUrl.split("?")[0] ?? ""
    const prefix = `${base.replace(/\/?$/, "/")}wasm/`
    const rel = pathname.startsWith(prefix)
      ? pathname.slice(prefix.length)
      : pathname.startsWith("/wasm/")
      ? pathname.slice("/wasm/".length)
      : null
    if (!rel || !(WASM_FILES as ReadonlyArray<string>).includes(rel)) return null
    return path.join(wasmDir, rel)
  }

  return {
    name: "kurogo:tinybrowser-wasm",
    configResolved(config) {
      base = config.base
      outDir = path.resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const filePath = serveWasmMiddleware(req.url)
        if (!filePath) return next()
        res.setHeader("Content-Type", "application/wasm")
        res.setHeader("Cache-Control", "public, max-age=3600")
        fs.createReadStream(filePath).pipe(res)
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const filePath = serveWasmMiddleware(req.url)
        if (!filePath) return next()
        res.setHeader("Content-Type", "application/wasm")
        res.setHeader("Cache-Control", "public, max-age=3600")
        fs.createReadStream(filePath).pipe(res)
      })
    },
    writeBundle(options) {
      // Only copy into the client bundle output directory (skip SSR output)
      const targetDir = options.dir ? path.resolve(options.dir) : outDir
      if (targetDir.includes("ssr")) return
      const wasmOutDir = path.join(targetDir, "wasm")
      fs.mkdirSync(wasmOutDir, { recursive: true })
      for (const file of WASM_FILES) {
        fs.copyFileSync(path.join(wasmDir, file), path.join(wasmOutDir, file))
      }
    }
  }
}
