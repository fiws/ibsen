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
        "Run editable Kurogo Effect programs directly in the browser against a live sandbox app with locators, network interception, dialogs, and Play assertions."
    })
  ],
  view: (h) =>
    h.article.class("doc-article doc-playground").children(
      h.header.class("page-header playground-header").children(
        h.h1.class("page-title").children("Interactive Playground"),
        h.p.class("page-lead").children(
          "Execute real ",
          h.code.children("kurogo"),
          " and ",
          h.code.children("kurogo/testing"),
          " Effect programs against an in-browser ",
          h.code.children("@tinybrowser/wasm"),
          " engine over W3C WebDriver BiDi. Edit any locator, ",
          h.code.children("Schema"),
          ", ",
          h.code.children("Intercept"),
          " route, ",
          h.code.children("Play"),
          " gate, or raw ",
          h.code.children("TinyBrowser.send"),
          " BiDi command and press ",
          h.kbd.class("inline-kbd").children("⌘↵"),
          " to run."
        )
      ),
      InteractiveDemo(h, {
        key: "playground-demo",
        props: {
          instanceId: "playground-demo",
          variant: "full"
        }
      }),
      h.div.class("playground-tips").children(
        h.div.class("playground-tip").children(
          h.strong.children("Inspect raw WebDriver BiDi"),
          h.p.children(
            "Open the ",
            h.strong.children("BiDi"),
            " inspector tab during any run or try ",
            h.em.children("Raw BiDi Protocol"),
            " to send typed ",
            h.code.children("TinyBrowser.send(Bidi.*)"),
            " commands directly to TinyBrowser WASM."
          )
        ),
        h.div.class("playground-tip").children(
          h.strong.children("Try breaking strict mode"),
          h.p.children(
            "In ",
            h.em.children("Locators & Schema"),
            ", change ",
            h.code.children("\"Effect\""),
            " to ",
            h.code.children("\"\""),
            " so all three products match — Kurogo raises a typed ",
            h.code.children("StrictModeError"),
            "."
          )
        ),
        h.div.class("playground-tip").children(
          h.strong.children("Step through held BiDi requests"),
          h.p.children(
            "Select ",
            h.em.children("Play: Network Gate"),
            " and click ",
            h.strong.children("Step"),
            " to watch ",
            h.code.children("POST /api/orders"),
            " pause in real BiDi ",
            h.code.children("network.beforeRequestSent"),
            " while the button stays disabled."
          )
        )
      ),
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
