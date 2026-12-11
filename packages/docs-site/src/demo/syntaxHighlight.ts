import type * as Html from "effect/ui/html/Html"

type TokenKind = "plain" | "kw" | "str" | "num" | "cmt" | "type" | "fn"

interface Token {
  readonly kind: TokenKind
  readonly text: string
}

const KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "return",
  "yield",
  "if",
  "else",
  "for",
  "while",
  "new",
  "typeof",
  "true",
  "false",
  "null",
  "undefined",
  "import",
  "from",
  "export",
  "as",
  "await",
  "async"
])

const MODULES = new Set([
  "Effect",
  "Layer",
  "Schema",
  "Console",
  "Duration",
  "Option",
  "Browser",
  "BrowserContext",
  "Locator",
  "Page",
  "Frame",
  "Intercept",
  "Dialog",
  "BrowserError",
  "TinyBrowser",
  "Bidi",
  "Expect",
  "Play",
  "Network",
  "Dialogs"
])

const TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/(?:\\.|[^/\\\n])+\/[gimsuy]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/g

export const tokenizeTs = (source: string): ReadonlyArray<Token> => {
  const tokens: Array<Token> = []
  let lastIndex = 0
  TOKEN_RE.lastIndex = 0

  for (let match = TOKEN_RE.exec(source); match !== null; match = TOKEN_RE.exec(source)) {
    if (match.index > lastIndex) {
      tokens.push({ kind: "plain", text: source.slice(lastIndex, match.index) })
    }
    const text = match[0]
    let kind: TokenKind = "plain"

    if (text.startsWith("//") || text.startsWith("/*")) {
      kind = "cmt"
    } else if (text.startsWith("\"") || text.startsWith("'") || text.startsWith("`")) {
      kind = "str"
    } else if (text.startsWith("/") && text.length > 1) {
      kind = "str"
    } else if (/^\d/.test(text)) {
      kind = "num"
    } else if (KEYWORDS.has(text)) {
      kind = "kw"
    } else if (MODULES.has(text)) {
      kind = "type"
    } else {
      const nextChar = source[TOKEN_RE.lastIndex]
      if (nextChar === "(") {
        kind = "fn"
      } else if (/^[A-Z]/.test(text)) {
        kind = "type"
      }
    }

    tokens.push({ kind, text })
    lastIndex = TOKEN_RE.lastIndex
  }

  if (lastIndex < source.length) {
    tokens.push({ kind: "plain", text: source.slice(lastIndex) })
  }

  return tokens
}

export const renderHighlightedEditorCode = <M>(h: Html.H<M>, source: string) => {
  const tokens = tokenizeTs(source)
  return [
    ...tokens.map((tok) =>
      tok.kind === "plain"
        ? h.text(tok.text)
        : h.span.class(`tok-${tok.kind}`).children(tok.text)
    ),
    // Trailing newline keeps <pre> height synced with <textarea> when ending with \n
    h.text("\n")
  ]
}
