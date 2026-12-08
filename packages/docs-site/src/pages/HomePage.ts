import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { ChevronRightIcon } from "../components/Icons.ts"
import { renderMarkdown } from "../components/MarkdownContent.ts"
import { referenceHref } from "../domain/Routes.ts"

export const HomePage = Html.component({
  name: "HomePage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(docsData.packageName),
    HtmlHead.meta({ name: "description", content: docsData.packageDescription })
  ],
  view: (h) =>
    h.article.class("doc-article doc-guide").children(
      renderMarkdown(h, docsData.guide.document, {
        keyPrefix: "guide",
        palette: docsData.palette,
        codeBlocks: docsData.guide.codeBlocks,
        headingIds: docsData.guide.headingIds
      }),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.span.class("pager-spacer"),
        h.a.class("pager-link is-next").attr("href", referenceHref()).children(
          h.span.class("pager-label").children("Next"),
          h.span.class("pager-title").children(
            "API Reference",
            ChevronRightIcon(h)
          )
        )
      )
    )
})
