import type * as Html from "effect/ui/html/Html"
import type { ModuleGroup } from "../domain/DocsData.ts"
import { type AppRoute, homeHref, moduleHref, playgroundHref, referenceHref } from "../domain/Routes.ts"

export const renderSidebarNav = <M>(
  h: Html.H<M>,
  options: {
    readonly groups: ReadonlyArray<ModuleGroup>
    readonly route: AppRoute
    readonly onNavigate?: M
  }
) => {
  const { groups, onNavigate, route } = options
  const activeSlug = route._tag === "Module" ? route.params["*"] : null

  const link = (href: string, label: string, active: boolean, mono = false) => {
    const el = h.a
      .class(
        [
          "sidebar-link",
          active ? "is-active" : "",
          mono ? "is-mono" : ""
        ]
          .filter(Boolean)
          .join(" ")
      )
      .attrs({
        href,
        ...(active ? { "aria-current": "page" as const } : {})
      })
    return onNavigate !== undefined
      ? el.on("click", onNavigate).children(label)
      : el.children(label)
  }

  return h.nav.class("sidebar-nav").attr("aria-label", "Documentation navigation").children(
    h.div.class("sidebar-section sidebar-primary").children(
      h.ul.class("sidebar-list").children(
        h.li.children(link(homeHref(), "Guide", route._tag === "Home")),
        h.li.children(link(playgroundHref(), "Playground", route._tag === "Playground")),
        h.li.children(link(referenceHref(), "API Reference", route._tag === "Reference"))
      )
    ),
    ...groups.map((group) =>
      h.div.class("sidebar-section").children(
        h.div.class("sidebar-group-title").children(group.label),
        h.ul.class("sidebar-list").children(
          group.modules.map((mod) => h.li.children(link(moduleHref(mod.slug), mod.name, activeSlug === mod.slug, true)))
        )
      )
    )
  )
}
