import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import type { HighlightedCode, TokenSpan } from "../domain/DocsData.ts"
import { CheckIcon, CopyIcon } from "./Icons.ts"

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  ResetCopied: {}
})

class CopyTextCommand extends Command.Service<CopyTextCommand>()("docs/CopyText", {
  args: { text: Schema.String },
  success: CopyMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ text }: { readonly text: string }) {
        yield* Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
          Effect.ignore
        )
        yield* Effect.sleep("1.5 seconds")
        return CopyMessage.ResetCopied()
      })
    )
  )
}

export const CopyButton = Html.component({
  name: "CopyButton",
  props: Schema.Struct({
    text: Schema.String,
    label: Schema.String
  }),
  model: Schema.Struct({
    copied: Schema.Boolean
  }),
  message: CopyMessage
}).make({
  init: () => ({ copied: false }),
  update: {
    ClickedCopy: ($) => $.evolve({ copied: true }).run(CopyTextCommand.make({ text: $.props.text })),
    ResetCopied: ($) => $.evolve({ copied: false })
  },
  view: (h, model) =>
    h.button
      .class(model.copied ? "copy-btn is-copied" : "copy-btn")
      .attrs({
        type: "button",
        "aria-label": model.copied ? "Copied" : h.props.label,
        title: model.copied ? "Copied" : h.props.label
      })
      .on("click", CopyMessage.ClickedCopy())
      .children(model.copied ? CheckIcon(h) : CopyIcon(h))
}).pipe(Component.provide(CopyTextCommand.layer))

const renderTokenSpan = <M>(
  h: Html.H<M>,
  span: TokenSpan,
  palette: ReadonlyArray<string>
) => {
  if (Predicate.isString(span)) {
    return h.text(span)
  }
  const color = palette[span[0]]
  return color
    ? h.span.style({ color }).children(span[1])
    : h.text(span[1])
}

export const codeToText = (lines: ReadonlyArray<ReadonlyArray<TokenSpan>>): string =>
  lines.map((line) => line.map((span) => (Predicate.isString(span) ? span : span[1])).join("")).join("\n")

export const renderHighlightedTokens = <M>(
  h: Html.H<M>,
  lines: ReadonlyArray<ReadonlyArray<TokenSpan>>,
  palette: ReadonlyArray<string>
) => {
  const lastIndex = lines.length - 1
  return lines.flatMap((line, lineIdx) => {
    const tokens = line.map((span) => renderTokenSpan(h, span, palette))
    return lineIdx < lastIndex ? [...tokens, h.text("\n")] : tokens
  })
}

export const renderHighlightedCode = <M>(
  h: Html.H<M>,
  code: HighlightedCode,
  palette: ReadonlyArray<string>,
  options: {
    readonly key: string
    readonly variant?: "code" | "signature"
  }
) => {
  const variant = options.variant ?? "code"
  const isSingleLine = code.lines.length <= 1
  const className = [
    "code-block",
    variant === "signature" ? "code-block-signature" : "",
    isSingleLine ? "is-single-line" : ""
  ]
    .filter(Boolean)
    .join(" ")

  return h.div.class(className).children(
    h.div.class("code-copy-slot").children(
      CopyButton(h, {
        key: `copy-${options.key}`,
        props: {
          text: codeToText(code.lines),
          label: variant === "signature" ? "Copy signature" : "Copy code"
        }
      })
    ),
    h.pre
      .class("code-pre")
      .attrs(code.language ? { "data-lang": code.language } : {})
      .children(
        h.code.class("code-content").children(
          renderHighlightedTokens(h, code.lines, palette)
        )
      )
  )
}
