import { defineConfig } from "cf/config"

export default defineConfig({
  worker: {
    name: "kurogo",
    compatibilityDate: "2026-12-11",
    assets: {
      notFoundHandling: "404-page"
    }
  }
})
