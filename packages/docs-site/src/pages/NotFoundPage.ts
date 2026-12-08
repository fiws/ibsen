import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import { docsData } from "virtual:docs"
import { homeHref, referenceHref } from "../domain/Routes.ts"

export const renderNotFound = <M>(h: Html.H<M>) =>
  h.article.class("doc-article not-found").children(
    h.p.class("not-found-code").children("404"),
    h.h1.class("page-title").children("Page not found"),
    h.p.class("page-lead").children(
      "The requested documentation page does not exist or has moved."
    ),
    h.div.class("not-found-actions").children(
      h.a.class("btn-primary").attr("href", homeHref()).children("Back to Guide"),
      h.a.class("btn-secondary").attr("href", referenceHref()).children("API Reference")
    )
  )

export const NotFoundPage = Html.component({
  name: "NotFoundPage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(`Page not found · ${docsData.packageName}`)
  ],
  view: (h) => renderNotFound(h)
})
