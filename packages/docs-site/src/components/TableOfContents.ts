import type * as Html from "effect/ui/html/Html"
import type { TocEntry } from "../domain/DocsData.ts"

export const renderTableOfContents = <M>(
  h: Html.H<M>,
  options: {
    readonly items: ReadonlyArray<TocEntry>
    readonly activeId: string | null
  }
) => {
  if (options.items.length === 0) return undefined
  const activeId = options.activeId ?? options.items[0]?.id ?? null
  const hasNested = options.items.some((item) => item.depth >= 3)

  return h.aside.class("toc-rail").attr("aria-label", "On this page").children(
    h.div.class("toc-inner").children(
      h.div.class("toc-title").children("On this page"),
      h.ul.class("toc-list").children(
        options.items.map((item) => {
          const isActive = item.id === activeId
          const isNested = item.depth >= 3
          const isGroup = !isNested && hasNested && item.mono === false
          const itemClass = [
            "toc-item",
            isNested ? "is-nested" : "",
            isGroup ? "is-group" : ""
          ]
            .filter(Boolean)
            .join(" ")
          const linkClass = [
            "toc-link",
            isActive ? "is-active" : "",
            item.mono ? "is-mono" : ""
          ]
            .filter(Boolean)
            .join(" ")

          return h.li.class(itemClass).children(
            h.a
              .class(linkClass)
              .attrs({
                href: `#${item.id}`,
                ...(isActive ? { "aria-current": "location" as const } : {})
              })
              .children(item.text)
          )
        })
      )
    )
  )
}
