import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import { MoonIcon, SunIcon } from "./Icons.ts"

const ThemeMessage = UiSchema.TaggedEnum({
  ClickedToggle: {}
})

class ToggleThemeCommand extends Command.Service<ToggleThemeCommand>()("docs/ToggleTheme", {
  args: {},
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*() {
        yield* Effect.sync(() => {
          const root = document.documentElement
          const current = root.dataset.theme === "dark" ? "dark" : "light"
          const next = current === "dark" ? "light" : "dark"
          root.dataset.theme = next
          root.style.colorScheme = next
          try {
            localStorage.setItem("kurogo-docs-theme", next)
          } catch {
            // Storage may be unavailable in private browsing contexts.
          }
        })
      })
    )
  )
}

export const ThemeToggle = Html.component({
  name: "ThemeToggle",
  model: Schema.Struct({}),
  message: ThemeMessage
}).make({
  init: () => ({}),
  update: {
    ClickedToggle: ($) => $.run(ToggleThemeCommand.make({}).pipe(Command.asNoop))
  },
  view: (h) =>
    h.button
      .class("icon-btn theme-toggle")
      .attrs({
        type: "button",
        "aria-label": "Toggle color theme",
        title: "Toggle color theme"
      })
      .on("click", ThemeMessage.ClickedToggle())
      .children(SunIcon(h), MoonIcon(h))
}).pipe(Component.provide(ToggleThemeCommand.layer))
