import * as Schema from "effect/Schema"
import * as Html from "effect/ui/html/Html"
import { Dialog, DialogDismissReason } from "effect/ui/kit/Dialog"
import * as UiSchema from "effect/ui/UiSchema"
import { docsData } from "virtual:docs"
import { homeHref, moduleHref, playgroundHref, referenceHref } from "../domain/Routes.ts"
import { searchDocs } from "../domain/Search.ts"
import { CloseIcon, SearchIcon } from "./Icons.ts"

const SearchDialogMessage = UiSchema.TaggedEnum({
  RequestedClose: { reason: DialogDismissReason },
  UpdatedQuery: { query: Schema.String },
  MovedSelection: { delta: Schema.Number },
  HoveredResult: { index: Schema.Number },
  ConfirmedSelection: {},
  ClickedResult: { path: Schema.String, hash: Schema.NullOr(Schema.String) }
})

export const SearchDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  Selected: { path: Schema.String, hash: Schema.NullOr(Schema.String) }
})

const itemHref = (path: string, hash: string | null): string => {
  if (path === "/") return homeHref(hash)
  if (path === "/playground") return playgroundHref(hash)
  if (path === "/reference") return referenceHref(hash)
  if (path.startsWith("/modules/")) return moduleHref(path.slice("/modules/".length), hash)
  return path
}

const highlightTitle = <M>(h: Html.H<M>, title: string, query: string) => {
  const trimmed = query.trim()
  if (trimmed === "") return title
  const idx = title.toLowerCase().indexOf(trimmed.toLowerCase())
  if (idx === -1) return title
  const before = title.slice(0, idx)
  const match = title.slice(idx, idx + trimmed.length)
  const after = title.slice(idx + trimmed.length)
  return [
    before ? h.text(before) : undefined,
    h.mark.class("search-mark").children(match),
    after ? h.text(after) : undefined
  ]
}

export const SearchDialog = Html.component({
  name: "SearchDialog",
  props: Schema.Struct({
    open: Schema.Boolean
  }),
  model: Schema.Struct({
    query: Schema.String,
    selectedIndex: Schema.Number
  }),
  message: SearchDialogMessage,
  events: SearchDialogEvents
}).make({
  init: () => ({ query: "", selectedIndex: 0 }),
  update: {
    RequestedClose: ($) => $.evolve({ query: "", selectedIndex: 0 }).emit(SearchDialogEvents.Closed()),
    UpdatedQuery: ($, { query }) => $.evolve({ query, selectedIndex: 0 }),
    MovedSelection: ($, { delta }) => {
      const results = searchDocs(docsData.searchIndex, $.model.query)
      if (results.length === 0) return $.model
      const next = ($.model.selectedIndex + delta + results.length) % results.length
      return $.evolve({ selectedIndex: next })
    },
    HoveredResult: ($, { index }) => $.evolve({ selectedIndex: index }),
    ConfirmedSelection: ($) => {
      const results = searchDocs(docsData.searchIndex, $.model.query)
      const chosen = results[$.model.selectedIndex] ?? results[0]
      if (!chosen) return $.model
      return $.evolve({ query: "", selectedIndex: 0 }).emit(
        SearchDialogEvents.Selected({ path: chosen.path, hash: chosen.hash })
      )
    },
    ClickedResult: ($, { hash, path }) =>
      $.evolve({ query: "", selectedIndex: 0 }).emit(
        SearchDialogEvents.Selected({ path, hash })
      )
  },
  view: (h, model) => {
    const results = searchDocs(docsData.searchIndex, model.query)
    const activeIndex = results.length > 0 ? Math.min(model.selectedIndex, results.length - 1) : -1

    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => SearchDialogMessage.RequestedClose({ reason }),
        Settled: () => undefined
      },
      view: (dialog) =>
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("dialog-backdrop")),
          dialog.viewport(h.div.class("search-viewport")).children(
            dialog.popup(h.div.class("search-popup")).children(
              dialog.title(h.h2.class("sr-only")).children("Search documentation"),
              h.div.class("search-input-row").children(
                SearchIcon(h, 16),
                dialog.initialFocus(
                  h.input
                    .class("search-input")
                    .attrs({
                      type: "search",
                      placeholder: "Search modules, functions, types…",
                      autocomplete: "off",
                      spellcheck: "false",
                      "aria-label": "Search documentation",
                      "aria-autocomplete": "list",
                      "aria-controls": "search-results-list"
                    })
                    .value(model.query)
                    .on("input", ({ value }) => SearchDialogMessage.UpdatedQuery({ query: value }))
                    .on(
                      "keydown",
                      ({ composing, key }) => {
                        if (composing) return undefined
                        if (key === "ArrowDown") return SearchDialogMessage.MovedSelection({ delta: 1 })
                        if (key === "ArrowUp") return SearchDialogMessage.MovedSelection({ delta: -1 })
                        if (key === "Enter") return SearchDialogMessage.ConfirmedSelection()
                        return undefined
                      },
                      { preventDefault: true }
                    )
                ),
                dialog.close(
                  h.button
                    .class("icon-btn search-close")
                    .attrs({ type: "button", "aria-label": "Close search" })
                ).children(CloseIcon(h, 15))
              ),
              h.div.class("search-results-wrap").children(
                results.length === 0
                  ? h.div.class("search-empty").children(`No results for "${model.query.trim()}"`)
                  : h.ul
                    .id("search-results-list")
                    .class("search-results")
                    .attr("role", "listbox")
                    .children(
                      results.map((item, idx) => {
                        const selected = idx === activeIndex
                        return h.li
                          .class(selected ? "search-result-item is-selected" : "search-result-item")
                          .attrs({
                            role: "option",
                            "aria-selected": `${selected}`
                          })
                          .on("pointermove", SearchDialogMessage.HoveredResult({ index: idx }))
                          .children(
                            h.a
                              .class("search-result-link")
                              .attr("href", itemHref(item.path, item.hash))
                              .on(
                                "click",
                                SearchDialogMessage.ClickedResult({
                                  path: item.path,
                                  hash: item.hash
                                }),
                                { preventDefault: true }
                              )
                              .children(
                                h.span
                                  .class(
                                    item.kind === "guide"
                                      ? "search-result-title"
                                      : "search-result-title is-mono"
                                  )
                                  .children(highlightTitle(h, item.title, model.query)),
                                h.span.class("search-result-meta").children(item.subtitle)
                              )
                          )
                      })
                    )
              ),
              h.div.class("search-footer").children(
                h.span.class("search-hint").children(
                  h.kbd.children("↑↓"),
                  " navigate"
                ),
                h.span.class("search-hint").children(
                  h.kbd.children("↵"),
                  " open"
                ),
                h.span.class("search-hint").children(
                  h.kbd.children("esc"),
                  " close"
                )
              )
            )
          )
        ) ?? h.text("")
    })
  }
})
