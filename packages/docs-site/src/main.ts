import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as BrowserRouter from "effect/ui/html/BrowserRouter"
import * as HtmlHydrate from "effect/ui/html/HtmlHydrate"
import * as Router from "effect/ui/Router"
import { App } from "./components/App.ts"
import { AppRoute } from "./domain/Routes.ts"

const root = document.getElementById("app")!
const stateEl = document.getElementById("state")
const state = stateEl?.textContent ? JSON.parse(stateEl.textContent) : undefined

const Main = HtmlHydrate.hydrate(
  App,
  Router.props(AppRoute),
  root,
  state
).pipe(
  Layer.provide(
    BrowserRouter.layer({
      routes: AppRoute,
      base: import.meta.env.BASE_URL
    })
  )
)

Layer.launch(Main).pipe(Effect.runFork)
