import * as Data from "effect/Data"
import * as Result from "effect/Result"
import type * as Cddl from "../Cddl.ts"

/** Error returned when a CDDL document cannot be tokenized or parsed. */
export class CddlParseError extends Data.TaggedError("CddlParseError")<{
  readonly message: string
  readonly line: number
  readonly column: number
}> {}

type TokenKind =
  | "ident"
  | "string"
  | "number"
  | "control"
  | "punct"
  | "eof"

interface Token {
  readonly kind: TokenKind
  readonly value: string
  readonly line: number
  readonly column: number
}

const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch)
const isIdentCont = (ch: string): boolean => /[A-Za-z0-9_-]/.test(ch)
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9"

const tokenize = (source: string): Result.Result<ReadonlyArray<Token>, CddlParseError> => {
  const tokens: Array<Token> = []
  let i = 0
  let line = 1
  let column = 1

  const advance = (): string => {
    const ch = source[i++]
    if (ch === "\n") {
      line++
      column = 1
    } else {
      column++
    }
    return ch
  }

  while (i < source.length) {
    const ch = source[i]

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance()
      continue
    }

    // Comment (; to end of line)
    if (ch === ";") {
      while (i < source.length && source[i] !== "\n") advance()
      continue
    }

    const startLine = line
    const startCol = column

    // String literal
    if (ch === "\"") {
      advance()
      let value = ""
      let closed = false
      while (i < source.length) {
        const c = advance()
        if (c === "\\") {
          if (i >= source.length) break
          const esc = advance()
          if (esc === "n") value += "\n"
          else if (esc === "r") value += "\r"
          else if (esc === "t") value += "\t"
          else value += esc
        } else if (c === "\"") {
          closed = true
          break
        } else {
          value += c
        }
      }
      if (!closed) {
        return Result.fail(
          new CddlParseError({ message: "Unterminated string literal", line: startLine, column: startCol })
        )
      }
      tokens.push({ kind: "string", value, line: startLine, column: startCol })
      continue
    }

    // Multi-character punctuation
    if (source.startsWith("...", i)) {
      advance()
      advance()
      advance()
      tokens.push({ kind: "punct", value: "...", line: startLine, column: startCol })
      continue
    }
    if (source.startsWith("..", i)) {
      advance()
      advance()
      tokens.push({ kind: "punct", value: "..", line: startLine, column: startCol })
      continue
    }
    if (source.startsWith("//", i)) {
      advance()
      advance()
      tokens.push({ kind: "punct", value: "//", line: startLine, column: startCol })
      continue
    }
    if (source.startsWith("=>", i)) {
      advance()
      advance()
      tokens.push({ kind: "punct", value: "=>", line: startLine, column: startCol })
      continue
    }

    // Control operator (.default, .ge, .le, .gt, .lt, .regexp, .size, ...)
    if (ch === "." && i + 1 < source.length && isIdentStart(source[i + 1])) {
      advance()
      let name = ""
      while (i < source.length && isIdentCont(source[i])) {
        name += advance()
      }
      tokens.push({ kind: "control", value: name, line: startLine, column: startCol })
      continue
    }

    // Number (int or float, optionally negative)
    if (isDigit(ch) || (ch === "-" && i + 1 < source.length && isDigit(source[i + 1]))) {
      let raw = ""
      if (ch === "-") raw += advance()
      while (i < source.length && isDigit(source[i])) raw += advance()
      // Only consume decimal fraction if "." is followed by a digit (do not consume "..")
      if (i + 1 < source.length && source[i] === "." && isDigit(source[i + 1])) {
        raw += advance()
        while (i < source.length && isDigit(source[i])) raw += advance()
      }
      tokens.push({ kind: "number", value: raw, line: startLine, column: startCol })
      continue
    }

    // Identifier (allows embedded single dots like `browsingContext.Navigate`)
    if (isIdentStart(ch)) {
      let name = advance()
      while (i < source.length) {
        if (isIdentCont(source[i])) {
          name += advance()
        } else if (source[i] === "." && i + 1 < source.length && isIdentStart(source[i + 1])) {
          name += advance()
          name += advance()
        } else {
          break
        }
      }
      tokens.push({ kind: "ident", value: name, line: startLine, column: startCol })
      continue
    }

    // Single-character punctuation
    if ("{}()[]:,?*+/=".includes(ch)) {
      advance()
      tokens.push({ kind: "punct", value: ch, line: startLine, column: startCol })
      continue
    }

    return Result.fail(
      new CddlParseError({
        message: `Unexpected character "${ch}"`,
        line: startLine,
        column: startCol
      })
    )
  }

  tokens.push({ kind: "eof", value: "", line, column })
  return Result.succeed(tokens)
}

/** @internal */
export const parseCddl = (source: string): Result.Result<Cddl.CddlDocument, CddlParseError> => {
  const lexed = tokenize(source)
  if (Result.isFailure(lexed)) return Result.fail(lexed.failure)
  const tokens = lexed.success
  let pos = 0

  const peek = (offset = 0): Token => tokens[Math.min(pos + offset, tokens.length - 1)]
  const consume = (): Token => tokens[pos++]

  const isPunct = (value: string, offset = 0): boolean => {
    const tok = peek(offset)
    return tok.kind === "punct" && tok.value === value
  }

  const expectPunct = (value: string): Token => {
    const tok = peek()
    if (tok.kind === "punct" && tok.value === value) {
      return consume()
    }
    throw new CddlParseError({
      message: `Expected "${value}", got ${tok.kind}("${tok.value}")`,
      line: tok.line,
      column: tok.column
    })
  }

  const isCloseDelimiter = (): boolean =>
    isPunct("}") || isPunct(")") || isPunct("]") || isPunct("//") || peek().kind === "eof"

  const parseTypeExpr = (): Cddl.CddlExpr => {
    const first = parseType1()
    if (!isPunct("/")) return first
    const options: Array<Cddl.CddlExpr> = [first]
    while (isPunct("/")) {
      consume()
      options.push(parseType1())
    }
    return { _tag: "Choice", options }
  }

  const parseType1 = (): Cddl.CddlExpr => {
    let expr = parseType2()
    while (true) {
      if (isPunct("..") || isPunct("...")) {
        const op = consume().value
        const max = parseType2()
        expr = { _tag: "Range", min: expr, max, exclusive: op === "..." }
      } else if (peek().kind === "control") {
        const operator = consume().value
        const arg = parseType2()
        expr = { _tag: "Control", target: expr, operator, arg }
      } else {
        break
      }
    }
    return expr
  }

  const parseGroupChoice = (closePunct: "}" | ")" | "]"): ReadonlyArray<ReadonlyArray<Cddl.GroupEntry>> => {
    const branches: Array<ReadonlyArray<Cddl.GroupEntry>> = []
    if (isPunct(closePunct)) return branches
    while (true) {
      const entries: Array<Cddl.GroupEntry> = []
      while (!isPunct(closePunct) && !isPunct("//") && peek().kind !== "eof") {
        entries.push(parseGroupEntry())
        if (isPunct(",")) consume()
      }
      branches.push(entries)
      if (isPunct("//")) {
        const sep = consume()
        if (isPunct(closePunct) || isPunct("//") || peek().kind === "eof") {
          throw new CddlParseError({
            message: "Empty group choice branch after \"//\"",
            line: sep.line,
            column: sep.column
          })
        }
        continue
      }
      break
    }
    return branches
  }

  const parseGroupEntry = (): Cddl.GroupEntry => {
    let occurrence: Cddl.Occurrence | undefined = undefined
    if (isPunct("?") || isPunct("*") || isPunct("+")) {
      occurrence = consume().value as Cddl.Occurrence
    }

    // Named member: `ident : TypeExpr` or `"str" : TypeExpr`
    if ((peek().kind === "ident" || peek().kind === "string") && isPunct(":", 1)) {
      const key = consume().value
      consume() // ":"
      const value = parseTypeExpr()
      return { _tag: "Member", occurrence, key, value }
    }

    const first = parseTypeExpr()
    if (isPunct("=>")) {
      consume()
      const value = parseTypeExpr()
      return { _tag: "Index", occurrence, key: first, value }
    }

    return { _tag: "Embedded", occurrence, value: first }
  }

  const parseType2 = (): Cddl.CddlExpr => {
    const tok = peek()
    if (tok.kind === "ident") {
      consume()
      return { _tag: "Ident", name: tok.value }
    }
    if (tok.kind === "string") {
      consume()
      return { _tag: "String", value: tok.value }
    }
    if (tok.kind === "number") {
      consume()
      return { _tag: "Number", value: Number(tok.value) }
    }
    if (isPunct("{")) {
      consume()
      const branches = parseGroupChoice("}")
      expectPunct("}")
      return { _tag: "Map", branches }
    }
    if (isPunct("(")) {
      consume()
      const branches = parseGroupChoice(")")
      expectPunct(")")
      // Unwrap simple parenthesized type expressions like `(A / B)` or `(js-uint .ge 1)`
      if (
        branches.length === 1 &&
        branches[0].length === 1 &&
        branches[0][0]._tag === "Embedded" &&
        branches[0][0].occurrence === undefined
      ) {
        return branches[0][0].value
      }
      return { _tag: "Group", branches }
    }
    if (isPunct("[")) {
      consume()
      const branches = parseGroupChoice("]")
      expectPunct("]")
      return { _tag: "Array", branches }
    }

    throw new CddlParseError({
      message: `Unexpected token ${tok.kind}("${tok.value}") while parsing CDDL expression`,
      line: tok.line,
      column: tok.column
    })
  }

  try {
    const rules: Array<Cddl.CddlRule> = []
    while (peek().kind !== "eof") {
      const nameTok = peek()
      if (nameTok.kind !== "ident") {
        throw new CddlParseError({
          message: `Expected rule name identifier, got ${nameTok.kind}("${nameTok.value}")`,
          line: nameTok.line,
          column: nameTok.column
        })
      }
      consume()
      expectPunct("=")
      const expr = parseTypeExpr()
      if (isCloseDelimiter() && peek().kind !== "eof") {
        const bad = peek()
        throw new CddlParseError({
          message: `Unexpected delimiter "${bad.value}" after rule "${nameTok.value}"`,
          line: bad.line,
          column: bad.column
        })
      }
      rules.push({ name: nameTok.value, expr })
    }
    return Result.succeed({ rules })
  } catch (err) {
    if (err instanceof CddlParseError) {
      return Result.fail(err)
    }
    return Result.fail(
      new CddlParseError({
        message: err instanceof Error ? err.message : String(err),
        line: peek().line,
        column: peek().column
      })
    )
  }
}

const dedent = (text: string): string => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  let min = Infinity
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const match = /^\s+/.exec(line)
    min = Math.min(min, match !== null ? match[0].length : 0)
  }
  if (!Number.isFinite(min)) return ""
  return lines.map((line) => line.slice(min)).join("\n").trim()
}

const decodeHtmlEntities = (source: string): string =>
  source
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")

/** @internal */
export const extractFromSpec = (specText: string): Readonly<Record<string, string>> => {
  const byModule: Record<string, Array<string>> = {}
  const re = /<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(specText)) !== null) {
    const attrs = match[1]
    const classMatch = /\bclass\s*=\s*"([^"]*)"/i.exec(attrs) ?? /\bclass\s*=\s*'([^']*)'/i.exec(attrs)
    if (classMatch === null) continue
    const classes = classMatch[1].split(/\s+/)
    if (!classes.includes("cddl")) continue
    const modMatch = /\bdata-cddl-module\s*=\s*"([^"]*)"/i.exec(attrs) ??
      /\bdata-cddl-module\s*=\s*'([^']*)'/i.exec(attrs)
    if (modMatch === null) continue
    const modules = modMatch[1].split(",").map((s) => s.trim()).filter((s) => s.length > 0)
    const body = dedent(decodeHtmlEntities(match[2]))
    if (body.length === 0) continue
    for (const mod of modules) {
      ;(byModule[mod] ??= []).push(body)
    }
  }
  const out: Record<string, string> = {}
  for (const [mod, blocks] of Object.entries(byModule)) {
    out[mod] = `${blocks.join("\n\n")}\n`
  }
  return out
}
