import * as path from "node:path"
import { defineConfig, mergeConfig, type ViteUserConfig } from "vitest/config"

const exclude = [
  "**/.*/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/typetest/**",
  "**/coverage/**",
  "**/*.d.ts",
  "**/*.config.*",
  "**/vitest.*"
]

const shared: ViteUserConfig = {
  server: {
    watch: {
      ignored: exclude
    }
  },
  resolve: {
    tsconfigPaths: true
  },
  test: {
    exclude,
    passWithNoTests: true,
    setupFiles: [path.join(import.meta.dirname, "vitest.setup.ts")],
    sequence: {
      concurrent: true
    },
    include: ["test/**/*.test.{ts,tsx}"]
  }
}

const project = (name: string, directory: string, config: ViteUserConfig = {}) => [
  mergeConfig(shared, mergeConfig({ root: directory, test: { name } }, config))
]

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      ...project("@ibsen/bidi", "packages/bidi"),
      ...project("@ibsen/bidi-protocol", "packages/bidi-protocol"),
      ...project("@ibsen/cdp", "packages/cdp"),
      ...project("@ibsen/cdp-protocol", "packages/cdp-protocol"),
      ...project("ibsen", "packages/ibsen"),
      ...project("@ibsen/bidi-generator", "packages/tools/bidi-generator"),
      ...project("@ibsen/cdp-generator", "packages/tools/cdp-generator")
    ]
  }
})
