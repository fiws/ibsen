import * as Route from "effect/ui/Route"

export const AppRoute = Route.union({
  Home: Route.make("/"),
  Playground: Route.make("/playground"),
  Reference: Route.make("/reference"),
  Module: Route.make("/modules/*"),
  NotFound: Route.make("/*")
})

export type AppRoute = typeof AppRoute.Type

export const moduleHref = (slug: string, hash?: string | null): string => {
  const base = AppRoute.Module.href({ params: { "*": slug } })
  return hash ? `${base}#${hash}` : base
}

export const homeHref = (hash?: string | null): string => {
  const base = AppRoute.Home.href()
  return hash ? `${base}#${hash}` : base
}

export const playgroundHref = (hash?: string | null): string => {
  const base = AppRoute.Playground.href()
  return hash ? `${base}#${hash}` : base
}

export const referenceHref = (hash?: string | null): string => {
  const base = AppRoute.Reference.href()
  return hash ? `${base}#${hash}` : base
}
