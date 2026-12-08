import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons.ts"
import { homeHref, moduleHref } from "../domain/Routes.ts"

export const ReferencePage = Html.component({
  name: "ReferencePage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(`API Reference · ${docsData.packageName}`),
    HtmlHead.meta({ name: "description", content: `Module reference for ${docsData.packageName}.` })
  ],
  view: (h) => {
    const firstModule = docsData.modules[0]

    return h.article.class("doc-article").children(
      h.header.class("page-header").children(
        h.h1.class("page-title").children("API Reference"),
        h.p.class("page-lead").children(
          `Modules exported by ${docsData.packageName}, grouped by entrypoint.`
        )
      ),
      ...docsData.groups.map((group) =>
        h.section.class("ref-group").children(
          h.h2.id(group.id).class("ref-group-heading prose-heading").children(
            h.code.class("ref-group-code").children(group.label),
            h.a
              .class("heading-anchor")
              .attrs({ href: `#${group.id}`, "aria-label": `Link to ${group.label}` })
              .children("#")
          ),
          h.div.class("ref-list").children(
            group.modules.map((mod) =>
              h.a.class("ref-row").attr("href", moduleHref(mod.slug)).children(
                h.span.class("ref-row-name").children(mod.name),
                mod.summary
                  ? h.span.class("ref-row-summary").children(mod.summary)
                  : undefined
              )
            )
          )
        )
      ),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.a.class("pager-link is-prev").attr("href", homeHref()).children(
          h.span.class("pager-label").children("Previous"),
          h.span.class("pager-title").children(ChevronLeftIcon(h), "Guide")
        ),
        firstModule
          ? h.a
            .class("pager-link is-next")
            .attr("href", moduleHref(firstModule.slug))
            .children(
              h.span.class("pager-label").children("Next"),
              h.span.class("pager-title").children(
                h.span.class("is-mono").children(firstModule.name),
                ChevronRightIcon(h)
              )
            )
          : h.span.class("pager-spacer")
      )
    )
  }
})
