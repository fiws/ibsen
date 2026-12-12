import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons.ts"
import { InteractiveDemo } from "../components/InteractiveDemo.ts"
import { homeHref, referenceHref } from "../domain/Routes.ts"

export const PlaygroundPage = Html.component({
  name: "PlaygroundPage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(`Playground — ${docsData.packageName}`),
    HtmlHead.meta({
      name: "description",
      content:
        "Run editable Kurogo Effect programs directly in the browser with locators, network interception, Play assertions, and raw WebDriver BiDi commands."
    })
  ],
  view: (h) =>
    h.article.class("doc-article doc-playground").children(
      h.header.class("page-header playground-header").children(
        h.h1.class("page-title").children("Playground"),
        h.p.class("page-lead").children(
          "Edit any program below and press ",
          h.kbd.class("inline-kbd").children("⌘↵"),
          " to run it live over WebDriver BiDi."
        )
      ),
      InteractiveDemo(h, {
        key: "playground-demo",
        props: {
          instanceId: "playground-demo",
          variant: "full"
        }
      }),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.a.class("pager-link is-prev").attr("href", homeHref()).children(
          h.span.class("pager-label").children("Previous"),
          h.span.class("pager-title").children(ChevronLeftIcon(h), "Guide")
        ),
        h.a.class("pager-link is-next").attr("href", referenceHref()).children(
          h.span.class("pager-label").children("Next"),
          h.span.class("pager-title").children("API Reference", ChevronRightIcon(h))
        )
      )
    )
})
