import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import * as Markdown from "effect/ui/html/Markdown"
import { docsData } from "virtual:docs"
import { ChevronRightIcon } from "../components/Icons.ts"
import { InteractiveDemo } from "../components/InteractiveDemo.ts"
import { renderMarkdown } from "../components/MarkdownContent.ts"
import { playgroundHref, referenceHref } from "../domain/Routes.ts"

const countBlocks = (blocks: ReadonlyArray<Markdown.Block>) => {
  let headings = 0
  let codeBlocks = 0
  const visit = (block: Markdown.Block): void => {
    switch (block._tag) {
      case "Heading":
        headings += 1
        break
      case "CodeBlock":
        codeBlocks += 1
        break
      case "Blockquote":
        block.blocks.forEach(visit)
        break
      case "List":
        block.items.forEach((item) => item.blocks.forEach(visit))
        break
      default:
        break
    }
  }
  blocks.forEach(visit)
  return { headings, codeBlocks }
}

const splitGuideDocument = () => {
  const doc = Markdown.decodeDocument(docsData.guide.document)
  const splitIdx = doc.blocks.findIndex((block) => block._tag === "Heading" && block.level === 2)
  if (splitIdx <= 0) {
    return {
      intro: null,
      rest: docsData.guide.document,
      introHeadingIds: [] as ReadonlyArray<string>,
      restHeadingIds: docsData.guide.headingIds,
      introCodeBlocks: [] as typeof docsData.guide.codeBlocks,
      restCodeBlocks: docsData.guide.codeBlocks
    }
  }

  const introBlocks = doc.blocks.slice(0, splitIdx)
  const restBlocks = doc.blocks.slice(splitIdx)
  const counts = countBlocks(introBlocks)

  return {
    intro: Markdown.encodeDocument({ blocks: introBlocks }),
    rest: Markdown.encodeDocument({ blocks: restBlocks }),
    introHeadingIds: docsData.guide.headingIds.slice(0, counts.headings),
    restHeadingIds: docsData.guide.headingIds.slice(counts.headings),
    introCodeBlocks: docsData.guide.codeBlocks.slice(0, counts.codeBlocks),
    restCodeBlocks: docsData.guide.codeBlocks.slice(counts.codeBlocks)
  }
}

const guideSplit = splitGuideDocument()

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
      guideSplit.intro
        ? renderMarkdown(h, guideSplit.intro, {
          keyPrefix: "guide-intro",
          palette: docsData.palette,
          codeBlocks: guideSplit.introCodeBlocks,
          headingIds: guideSplit.introHeadingIds
        })
        : undefined,
      h.section.class("home-demo-section").children(
        h.div.class("prose").children(
          h.h2.id("interactive-demo").class("prose-heading").children(
            "Interactive demo",
            h.a
              .class("heading-anchor")
              .attrs({ href: "#interactive-demo", "aria-label": "Link to section" })
              .children("#")
          ),
          h.p.children(
            "Try real ",
            h.code.children("kurogo"),
            " locators, network interception, dialog handlers, and ",
            h.code.children("Play"),
            " assertions live in your browser. Edit any snippet below or open the ",
            h.a.attr("href", playgroundHref()).children("full-screen playground"),
            "."
          )
        ),
        InteractiveDemo(h, {
          key: "home-demo",
          props: {
            instanceId: "home-demo",
            variant: "embedded"
          }
        })
      ),
      renderMarkdown(h, guideSplit.rest, {
        keyPrefix: "guide",
        palette: docsData.palette,
        codeBlocks: guideSplit.restCodeBlocks,
        headingIds: guideSplit.restHeadingIds
      }),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.span.class("pager-spacer"),
        h.a.class("pager-link is-next").attr("href", playgroundHref()).children(
          h.span.class("pager-label").children("Next"),
          h.span.class("pager-title").children(
            "Interactive Playground",
            ChevronRightIcon(h)
          )
        ),
        h.a.class("pager-link is-next").attr("href", referenceHref()).children(
          h.span.class("pager-label").children("API"),
          h.span.class("pager-title").children(
            "API Reference",
            ChevronRightIcon(h)
          )
        )
      )
    )
})
