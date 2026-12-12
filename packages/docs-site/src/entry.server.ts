/// <reference types="effect/ui/html/HtmlServerViteDocument" />
import { layerHttp } from "effect/ui/html/HtmlServerHttp"
import { docsData } from "virtual:docs"
import { document } from "virtual:effect/ui/document"
import { App } from "./components/App.ts"
import { AppRoute } from "./domain/Routes.ts"

export default layerHttp(App, {
  routes: AppRoute,
  base: import.meta.env.BASE_URL,
  document,
  status: (route) => {
    if (route._tag === "NotFound") return 404
    if (route._tag === "Module" && !(route.params["*"] in docsData.modulesBySlug)) return 404
    return 200
  }
})

export const prerender: ReadonlyArray<string> = [
  "/",
  "/playground",
  "/reference",
  ...docsData.modules.map((mod) => `/modules/${mod.slug}`),
  "/404"
]
