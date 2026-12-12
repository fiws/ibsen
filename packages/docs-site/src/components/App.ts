import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription"
import * as Router from "effect/ui/Router"
import * as UiSchema from "effect/ui/UiSchema"
import { docsData } from "virtual:docs"
import type { TocEntry } from "../domain/DocsData.ts"
import { AppRoute, homeHref, playgroundHref } from "../domain/Routes.ts"
import { HomePage } from "../pages/HomePage.ts"
import { ModulePage } from "../pages/ModulePage.ts"
import { NotFoundPage } from "../pages/NotFoundPage.ts"
import { PlaygroundPage } from "../pages/PlaygroundPage.ts"
import { ReferencePage } from "../pages/ReferencePage.ts"
import { BrandMark, GitHubIcon, MenuIcon, SearchIcon } from "./Icons.ts"
import { MobileNav } from "./MobileNav.ts"
import { SearchDialog } from "./SearchDialog.ts"
import { renderSidebarNav } from "./Sidebar.ts"
import { renderTableOfContents } from "./TableOfContents.ts"
import { ThemeToggle } from "./ThemeToggle.ts"

const AppNavigation = Router.navigable(AppRoute)

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledSearch: {},
  OpenedSearch: {},
  ClosedSearch: {},
  SelectedSearchResult: { path: Schema.String, hash: Schema.NullOr(Schema.String) },
  OpenedMobileNav: {},
  ClosedMobileNav: {},
  ScrolledWindow: {},
  UpdatedActiveToc: { id: Schema.NullOr(Schema.String) }
})

const tocForRoute = (route: AppRoute): ReadonlyArray<TocEntry> => {
  switch (route._tag) {
    case "Home":
      return docsData.guide.toc
    case "Playground":
      return []
    case "Reference":
      return docsData.groups.map((group) => ({
        id: group.id,
        text: group.label,
        depth: 2,
        mono: true
      }))
    case "Module":
      return docsData.modulesBySlug[route.params["*"]]?.toc ?? []
    case "NotFound":
      return []
  }
}

class ScrollToHashCommand extends Command.Service<ScrollToHashCommand>()("docs/ScrollToHash", {
  args: { hash: Schema.String },
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ hash }: { readonly hash: string }) {
        yield* Effect.sleep("20 millis")
        yield* Effect.sync(() => {
          const el = document.getElementById(hash)
          if (el) {
            el.scrollIntoView({ behavior: "instant", block: "start" })
            const nextUrl = `${window.location.pathname}${window.location.search}#${hash}`
            window.history.replaceState(window.history.state, "", nextUrl)
          }
        })
      })
    )
  )
}

class ResolveActiveHeadingCommand extends Command.Service<ResolveActiveHeadingCommand>()(
  "docs/ResolveActiveHeading",
  {
    args: { ids: Schema.Array(Schema.String) },
    success: AppMessage,
    mode: "switch"
  }
) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ ids }: { readonly ids: ReadonlyArray<string> }) {
        const activeId = yield* Effect.sync(() => {
          if (ids.length === 0) return null
          const offset = 104
          let current: string | null = ids[0] ?? null
          for (const id of ids) {
            const el = document.getElementById(id)
            if (!el) continue
            if (el.getBoundingClientRect().top <= offset) {
              current = id
            } else {
              break
            }
          }
          return current
        })
        return AppMessage.UpdatedActiveToc({ id: activeId })
      })
    )
  )
}

const pushForPath = (path: string) => {
  if (path === "/") return AppNavigation.Home.push().pipe(Command.asNoop)
  if (path === "/playground") return AppNavigation.Playground.push().pipe(Command.asNoop)
  if (path === "/reference") return AppNavigation.Reference.push().pipe(Command.asNoop)
  if (path.startsWith("/modules/")) {
    return AppNavigation.Module.push({ params: { "*": path.slice("/modules/".length) } }).pipe(
      Command.asNoop
    )
  }
  return AppNavigation.Home.push().pipe(Command.asNoop)
}

export const App = Html.component({
  name: "App",
  props: Schema.Struct({
    route: AppRoute
  }),
  model: Schema.Struct({
    route: AppRoute,
    searchOpen: Schema.Boolean,
    mobileNavOpen: Schema.Boolean,
    activeTocId: Schema.NullOr(Schema.String)
  }),
  message: AppMessage
}).make({
  init: ($) => ({
    route: $.props.route,
    searchOpen: false,
    mobileNavOpen: false,
    activeTocId: tocForRoute($.props.route)[0]?.id ?? null
  }),
  update: {
    ChangedRoute: ($, { route }) =>
      $.evolve({
        route,
        mobileNavOpen: false,
        activeTocId: tocForRoute(route)[0]?.id ?? null
      }),
    ToggledSearch: ($) => $.evolve({ searchOpen: (open) => !open, mobileNavOpen: false }),
    OpenedSearch: ($) => $.evolve({ searchOpen: true, mobileNavOpen: false }),
    ClosedSearch: ($) => $.evolve({ searchOpen: false }),
    SelectedSearchResult: ($, { hash, path }) => {
      const next = $.evolve({
        searchOpen: false,
        mobileNavOpen: false,
        activeTocId: hash
      }).run(pushForPath(path))
      return hash
        ? next.run(ScrollToHashCommand.make({ hash }).pipe(Command.asNoop))
        : next
    },
    OpenedMobileNav: ($) => $.evolve({ mobileNavOpen: true, searchOpen: false }),
    ClosedMobileNav: ($) => $.evolve({ mobileNavOpen: false }),
    ScrolledWindow: ($) => {
      const ids = tocForRoute($.model.route).map((item) => item.id)
      if (ids.length === 0) return $.model
      return $.run(ResolveActiveHeadingCommand.make({ ids }))
    },
    UpdatedActiveToc: ($, { id }) => $.model.activeTocId === id ? $.model : $.evolve({ activeTocId: id })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.shortcuts([
      {
        key: "k",
        mod: true,
        whileTyping: true,
        whileModal: true,
        message: AppMessage.ToggledSearch()
      },
      {
        key: "/",
        message: AppMessage.OpenedSearch()
      }
    ]),
    HtmlSubscription.onWindow("scroll", () => AppMessage.ScrolledWindow())
  ],
  head: () => [
    HtmlHead.lang("en")
  ],
  view: (h, model) => {
    const toc = tocForRoute(model.route)

    return h.div.class("docs-shell").children(
      h.a.class("skip-link").attr("href", "#main-content").children("Skip to content"),
      h.header.class("topbar").children(
        h.div.class("topbar-inner").children(
          h.div.class("topbar-left").children(
            h.button
              .class("icon-btn mobile-menu-btn")
              .attrs({
                type: "button",
                "aria-label": "Open navigation",
                "aria-expanded": `${model.mobileNavOpen}`
              })
              .on("click", AppMessage.OpenedMobileNav())
              .children(MenuIcon(h)),
            h.a.class("brand-link").attr("href", homeHref()).children(
              BrandMark(h),
              h.span.class("brand-name").children(docsData.packageName)
            ),
            h.span.class("brand-version").children(`v${docsData.packageVersion}`)
          ),
          h.div.class("topbar-right").children(
            h.a
              .class(model.route._tag === "Playground" ? "topbar-nav-link is-active" : "topbar-nav-link")
              .attrs({
                href: playgroundHref(),
                ...(model.route._tag === "Playground" ? { "aria-current": "page" as const } : {})
              })
              .children("Playground"),
            h.button
              .class("search-trigger")
              .attrs({
                type: "button",
                "aria-label": "Search documentation"
              })
              .on("click", AppMessage.OpenedSearch())
              .children(
                SearchIcon(h, 14),
                h.span.class("search-trigger-label").children("Search"),
                h.kbd.class("search-trigger-kbd").children("⌘K")
              ),
            ThemeToggle(h, { key: "theme-toggle" }),
            h.a
              .class("icon-btn")
              .attrs({
                href: docsData.repoUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                "aria-label": `${docsData.packageName} on GitHub`,
                title: "GitHub"
              })
              .children(GitHubIcon(h))
          )
        )
      ),
      h.div.class(model.route._tag === "Playground" ? "docs-layout is-wide" : "docs-layout").children(
        h.aside.class("sidebar-rail").children(
          h.div.class("sidebar-inner").children(
            renderSidebarNav(h, {
              groups: docsData.groups,
              route: model.route
            })
          )
        ),
        h.main.id("main-content").class("docs-main").children(
          AppRoute.match(model.route, {
            Home: (route) => HomePage(h, { key: AppRoute.printPath(route) }),
            Playground: (route) => PlaygroundPage(h, { key: AppRoute.printPath(route) }),
            Reference: (route) => ReferencePage(h, { key: AppRoute.printPath(route) }),
            Module: (route) =>
              ModulePage(h, {
                key: AppRoute.printPath(route),
                props: { slug: route.params["*"] }
              }),
            NotFound: (route) => NotFoundPage(h, { key: `404-${AppRoute.printPath(route)}` })
          })
        ),
        model.route._tag === "Playground"
          ? undefined
          : renderTableOfContents(h, {
            items: toc,
            activeId: model.activeTocId
          })
      ),
      SearchDialog(h, {
        key: "search-dialog",
        props: { open: model.searchOpen },
        onEmit: {
          Closed: () => AppMessage.ClosedSearch(),
          Selected: ({ hash, path }) => AppMessage.SelectedSearchResult({ path, hash })
        }
      }),
      MobileNav(h, {
        key: "mobile-nav",
        props: { open: model.mobileNavOpen, route: model.route },
        onEmit: {
          Closed: () => AppMessage.ClosedMobileNav()
        }
      })
    )
  }
}).pipe(
  Component.provide(ScrollToHashCommand.layer),
  Component.provide(ResolveActiveHeadingCommand.layer)
)
