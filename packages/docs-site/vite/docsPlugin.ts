import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Markdown from "effect/ui/html/Markdown"
import * as MarkdownParser from "effect/ui/html/MarkdownParser"
import * as fs from "node:fs"
import * as path from "node:path"
import { createHighlighter, type Highlighter } from "shiki"
import type { Plugin } from "vite"
import type {
  DocsSiteData,
  ExportMember,
  GuidePageData,
  HighlightedCode,
  ModuleCategory,
  ModuleExport,
  ModuleGroup,
  ModulePageData,
  ModuleSummary,
  SearchItem,
  TocEntry,
  TokenSpan
} from "../src/domain/DocsData.ts"

const VIRTUAL_ID = "virtual:docs"
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`

const DocgenFrontmatter = Schema.Struct({
  title: Schema.String,
  nav_order: Schema.optional(Schema.String),
  parent: Schema.optional(Schema.String)
})

const COLOR_REPLACEMENTS = {
  "github-light": { "#d73a49": "#b31d28", "#e36209": "#953800", "#6a737d": "#57606a" },
  "github-dark": { "#6a737d": "#8b949e" }
}

const SUPPORTED_LANGS = new Set([
  "ts",
  "tsx",
  "typescript",
  "js",
  "jsx",
  "javascript",
  "sh",
  "bash",
  "shell",
  "json",
  "html",
  "css"
])

const normalizeLanguage = (lang: string | null): string => {
  if (lang === null) return "text"
  const lower = lang.trim().toLowerCase()
  if (lower === "typescript") return "ts"
  if (lower === "javascript") return "js"
  if (lower === "shell") return "sh"
  return SUPPORTED_LANGS.has(lower) ? lower : "text"
}

const inlineText = (nodes: ReadonlyArray<Markdown.Inline>): string => {
  let out = ""
  for (const node of nodes) {
    switch (node._tag) {
      case "Text":
      case "InlineCode":
        out += node.value
        break
      case "HardBreak":
        out += " "
        break
      case "Emphasis":
      case "Strong":
      case "Strikethrough":
      case "Link":
        out += inlineText(node.content)
        break
      case "Image":
        out += node.alt
        break
    }
  }
  return out
}

const createSlugger = () => {
  const counts = new Map<string, number>()
  return (text: string): string => {
    const base = text
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-") || "section"
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    return count === 0 ? base : `${base}-${count}`
  }
}

const firstSentence = (text: string): string => {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (normalized === "") return ""
  const match = normalized.match(/^(.+?[.!?])(?:\s|$)/)
  const sentence = match ? match[1] : normalized
  return sentence.length > 180 ? `${sentence.slice(0, 177).trimEnd()}…` : sentence
}

const isSingleStrongText = (block: Markdown.Block, label: string): boolean => {
  if (block._tag !== "Paragraph" || block.content.length !== 1) return false
  const only = block.content[0]
  return only._tag === "Strong" && inlineText(only.content).trim() === label
}

const extractSourceLink = (block: Markdown.Block): string | null => {
  if (block._tag !== "Paragraph" || block.content.length !== 1) return null
  const only = block.content[0]
  if (only._tag === "Link" && inlineText(only.content).trim() === "Source") {
    return only.url
  }
  return null
}

const extractSince = (block: Markdown.Block): string | null => {
  if (block._tag !== "Paragraph") return null
  const text = inlineText(block.content).trim()
  const match = text.match(/^Since v(.+)$/)
  return match ? match[1].trim() : null
}

const fixSourceUrl = (url: string, relTsPath: string): string => {
  if (!relTsPath.includes("/")) return url
  const baseName = path.posix.basename(relTsPath)
  const marker = `/src/${baseName}`
  const idx = url.indexOf(marker)
  if (idx === -1) return url
  return `${url.slice(0, idx)}/src/${relTsPath}${url.slice(idx + marker.length)}`
}

const parseHeadingMeta = (heading: Markdown.Heading): {
  readonly fullText: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
} => {
  const fullText = inlineText(heading.content).trim()
  const deprecated = heading.content.some((node) => node._tag === "Strikethrough")
  const match = fullText.match(
    /^(.+?)\s+\((class|interface|type alias|namespace|namespace export|method|static method|property|function)\)$/
  )
  if (match) {
    return { fullText, name: match[1].trim(), kind: match[2], deprecated }
  }
  return { fullText, name: fullText, kind: null, deprecated }
}

const collectCodeBlocks = (blocks: ReadonlyArray<Markdown.Block>): Array<Markdown.CodeBlock> => {
  const out: Array<Markdown.CodeBlock> = []
  const visit = (nodes: ReadonlyArray<Markdown.Block>): void => {
    for (const node of nodes) {
      switch (node._tag) {
        case "CodeBlock":
          out.push(node)
          break
        case "List":
          for (const item of node.items) visit(item.blocks)
          break
        case "Blockquote":
        case "Island":
          visit(node.blocks)
          break
      }
    }
  }
  visit(blocks)
  return out
}

const collectHeadings = (blocks: ReadonlyArray<Markdown.Block>): Array<Markdown.Heading> => {
  const out: Array<Markdown.Heading> = []
  const visit = (nodes: ReadonlyArray<Markdown.Block>): void => {
    for (const node of nodes) {
      switch (node._tag) {
        case "Heading":
          out.push(node)
          break
        case "List":
          for (const item of node.items) visit(item.blocks)
          break
        case "Blockquote":
        case "Island":
          visit(node.blocks)
          break
      }
    }
  }
  visit(blocks)
  return out
}

const rewriteReadmeBlocks = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<Markdown.Block> =>
  blocks.filter((block) => {
    // Replace the standalone `[API Documentation](https://fiws.github.io/kurogo/)` self-link
    // since users are already on the docs site with dedicated top-level navigation.
    if (block._tag === "Paragraph" && block.content.length === 1) {
      const only = block.content[0]
      if (
        only._tag === "Link" &&
        only.url.replace(/\/$/, "") === "https://fiws.github.io/kurogo" &&
        inlineText(only.content).trim() === "API Documentation"
      ) {
        return false
      }
    }
    return true
  })

const makeTokenizer = (highlighter: Highlighter) => {
  const palette: Array<string> = []
  const paletteIndex = new Map<string, number>()

  const internColor = (color: string): number => {
    const existing = paletteIndex.get(color)
    if (existing !== undefined) return existing
    const idx = palette.length
    palette.push(color)
    paletteIndex.set(color, idx)
    return idx
  }

  const highlight = (raw: string, language: string | null): HighlightedCode => {
    const lang = normalizeLanguage(language)
    if (lang === "text") {
      const lines = raw.split("\n").map((line) => (line === "" ? [] : [line]))
      return { language, lines }
    }
    const result = highlighter.codeToTokens(raw, {
      lang: lang as never,
      themes: { light: "github-light", dark: "github-dark" },
      colorReplacements: COLOR_REPLACEMENTS,
      defaultColor: "light-dark()"
    })
    const lines: Array<Array<TokenSpan>> = result.tokens.map((line) => {
      const spans: Array<TokenSpan> = []
      for (const token of line) {
        const color = token.htmlStyle?.color
        if (!color) {
          spans.push(token.content)
        } else {
          spans.push([internColor(color), token.content])
        }
      }
      return spans
    })
    return { language, lines }
  }

  return { palette, highlight }
}

const GROUP_ORDER = ["kurogo", "kurogo/testing", "kurogo/bidi", "kurogo/cdp"]

const groupRank = (group: string): number => {
  const idx = GROUP_ORDER.indexOf(group)
  return idx === -1 ? GROUP_ORDER.length : idx
}

interface RawEntry {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly blocks: Array<Markdown.Block>
  readonly members: Array<RawMember>
}

interface RawMember {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly blocks: Array<Markdown.Block>
}

interface RawCategory {
  readonly id: string
  readonly name: string
  readonly entries: Array<RawEntry>
}

const finalizeEntryBlocks = (
  rawBlocks: ReadonlyArray<Markdown.Block>,
  relTsPath: string,
  highlight: (raw: string, language: string | null) => HighlightedCode
): {
  readonly body: Markdown.DocumentEncoded
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly signature: HighlightedCode | null
  readonly sourceUrl: string | null
  readonly since: string | null
  readonly summary: string
} => {
  const bodyBlocks: Array<Markdown.Block> = []
  let signature: HighlightedCode | null = null
  let sourceUrl: string | null = null
  let since: string | null = null

  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i]
    if (isSingleStrongText(block, "Signature")) {
      const next = rawBlocks[i + 1]
      if (next && next._tag === "CodeBlock") {
        signature = highlight(next.value, Option.getOrNull(next.language) ?? "ts")
        i++
        continue
      }
    }
    const maybeSource = extractSourceLink(block)
    if (maybeSource !== null) {
      sourceUrl = fixSourceUrl(maybeSource, relTsPath)
      continue
    }
    const maybeSince = extractSince(block)
    if (maybeSince !== null) {
      since = maybeSince
      continue
    }
    bodyBlocks.push(block)
  }

  const firstPara = bodyBlocks.find((b) => b._tag === "Paragraph")
  const summary = firstPara && firstPara._tag === "Paragraph" ? firstSentence(inlineText(firstPara.content)) : ""

  const doc: Markdown.Document = { blocks: bodyBlocks }
  const codeBlocks = collectCodeBlocks(bodyBlocks).map((cb) => highlight(cb.value, Option.getOrNull(cb.language)))

  return {
    body: Markdown.encodeDocument(doc),
    codeBlocks,
    signature,
    sourceUrl,
    since,
    summary
  }
}

export const buildDocsSiteData = async (repoRoot: string): Promise<DocsSiteData> => {
  const kurogoDir = path.join(repoRoot, "packages/kurogo")
  const modulesDir = path.join(kurogoDir, "docs/modules")
  const pkgJsonPath = path.join(kurogoDir, "package.json")
  const docgenJsonPath = path.join(kurogoDir, "docgen.json")
  const readmePath = path.join(kurogoDir, "README.md")

  if (!fs.existsSync(modulesDir)) {
    throw new Error(
      `No generated docs found in ${modulesDir}. Run "pnpm docgen" first.`
    )
  }

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
    readonly name: string
    readonly version: string
    readonly description: string
  }
  const docgenConfig = JSON.parse(fs.readFileSync(docgenJsonPath, "utf8")) as {
    readonly projectHomepage?: string
    readonly srcLink?: string
  }
  const repoUrl = docgenConfig.projectHomepage ?? "https://github.com/fiws/kurogo"
  const srcLinkBase = (docgenConfig.srcLink ?? `${repoUrl}/tree/main/packages/kurogo/src/`).replace(/\/?$/, "/")

  const highlighter = await createHighlighter({
    themes: ["github-light", "github-dark"],
    langs: ["ts", "tsx", "js", "jsx", "sh", "bash", "json", "html", "css"]
  })

  try {
    const { palette, highlight } = makeTokenizer(highlighter)

    // 1. Parse README.md for the Home / Guide page
    const readmeRaw = fs.readFileSync(readmePath, "utf8")
    const readmeParsed = MarkdownParser.parseMarkdownLenient(readmeRaw, {
      islands: {}
    })
    const guideBlocks = rewriteReadmeBlocks(readmeParsed.document.blocks)
    const guideSlugger = createSlugger()
    const guideHeadings = collectHeadings(guideBlocks)
    const guideHeadingIds: Array<string> = []
    const guideToc: Array<TocEntry> = []
    let guideTitle = pkg.name

    for (const heading of guideHeadings) {
      const text = inlineText(heading.content).trim()
      const id = guideSlugger(text)
      guideHeadingIds.push(id)
      if (heading.level === 1 && guideTitle === pkg.name) {
        guideTitle = text
      } else if (heading.level === 2 || heading.level === 3) {
        guideToc.push({ id, text, depth: heading.level })
      }
    }

    const firstGuidePara = guideBlocks.find((b) => b._tag === "Paragraph")
    const guideDescription = firstGuidePara && firstGuidePara._tag === "Paragraph"
      ? firstSentence(inlineText(firstGuidePara.content))
      : pkg.description

    const guideCodeBlocks = collectCodeBlocks(guideBlocks).map((cb) =>
      highlight(cb.value, Option.getOrNull(cb.language))
    )

    const guide: GuidePageData = {
      title: guideTitle,
      description: guideDescription,
      document: Markdown.encodeDocument({ blocks: guideBlocks }),
      headingIds: guideHeadingIds,
      codeBlocks: guideCodeBlocks,
      toc: [
        { id: "interactive-demo", text: "Interactive demo", depth: 2 },
        ...guideToc
      ]
    }

    // 2. Discover & parse all generated docgen module markdown files
    const mdFiles = Array.from(fs.globSync("**/*.ts.md", { cwd: modulesDir }))
      .map((rel) => rel.split(path.sep).join("/"))
      .sort()

    if (mdFiles.length === 0) {
      throw new Error(
        `No *.ts.md files found in ${modulesDir}. Run "pnpm docgen" first.`
      )
    }

    const searchIndex: Array<SearchItem> = [
      {
        id: "guide:playground",
        title: "Interactive Playground",
        subtitle: "Live sandbox · Run Kurogo in the browser",
        kind: "guide",
        path: "/playground",
        hash: null,
        keywords: "playground demo interactive sandbox locator intercept dialog play strict mode live"
      }
    ]

    for (const tocItem of guide.toc) {
      if (tocItem.depth === 2) {
        searchIndex.push({
          id: `guide:${tocItem.id}`,
          title: tocItem.text,
          subtitle: "Guide",
          kind: "guide",
          path: "/",
          hash: tocItem.id,
          keywords: `guide readme ${tocItem.text}`
        })
      }
    }

    const rawModules: Array<ModulePageData> = []

    for (const relMd of mdFiles) {
      const relTsPath = relMd.replace(/\.md$/, "") // e.g. "testing/Play.ts" or "Browser.ts"
      const slug = relTsPath.replace(/\.ts$/, "") // e.g. "testing/Play" or "Browser"
      const segments = slug.split("/")
      const name = segments[segments.length - 1]
      const subdir = segments.length > 1 ? segments.slice(0, -1).join("/") : null
      const group = subdir === null ? pkg.name : `${pkg.name}/${subdir}`
      const importPath = group
      const sourceUrl = `${srcLinkBase}${relTsPath}`

      const raw = fs.readFileSync(path.join(modulesDir, relMd), "utf8")
      const parsed = MarkdownParser.parseMarkdownLenient(raw, {
        islands: {},
        frontmatter: DocgenFrontmatter
      })

      const blocks = parsed.document.blocks
      const slugger = createSlugger()
      const overviewBlocks: Array<Markdown.Block> = []
      const rawCategories: Array<RawCategory> = []

      let inOverview = true
      let moduleSince: string | null = null
      let currentCategory: RawCategory | null = null
      let currentEntry: RawEntry | null = null
      let currentMember: RawMember | null = null

      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i]

        // Skip leading `## <Name>.ts overview` heading
        if (i === 0 && block._tag === "Heading" && block.level === 2) {
          const text = inlineText(block.content).trim()
          if (text.endsWith(" overview")) {
            continue
          }
        }

        // Skip docgen's inline `--- / ## Exports Grouped by Category / list / ---` block
        if (
          inOverview &&
          block._tag === "ThematicBreak" &&
          blocks[i + 1]?._tag === "Heading" &&
          inlineText((blocks[i + 1] as Markdown.Heading).content).trim() === "Exports Grouped by Category"
        ) {
          inOverview = false
          i += 1
          if (blocks[i + 1]?._tag === "List") i += 1
          if (blocks[i + 1]?._tag === "ThematicBreak") i += 1
          continue
        }

        if (block._tag === "Heading" && block.level === 1) {
          inOverview = false
          const catName = inlineText(block.content).trim()
          currentCategory = {
            id: slugger(catName),
            name: catName,
            entries: []
          }
          rawCategories.push(currentCategory)
          currentEntry = null
          currentMember = null
          continue
        }

        if (inOverview) {
          const maybeSince = extractSince(block)
          if (maybeSince !== null) {
            moduleSince = maybeSince
            continue
          }
          overviewBlocks.push(block)
          continue
        }

        if (block._tag === "Heading" && block.level === 2 && currentCategory !== null) {
          const meta = parseHeadingMeta(block)
          currentEntry = {
            id: slugger(meta.fullText),
            name: meta.name,
            kind: meta.kind,
            deprecated: meta.deprecated,
            blocks: [],
            members: []
          }
          currentCategory.entries.push(currentEntry)
          currentMember = null
          continue
        }

        if (block._tag === "Heading" && block.level >= 3 && currentEntry !== null) {
          const meta = parseHeadingMeta(block)
          currentMember = {
            id: slugger(meta.fullText),
            name: meta.name,
            kind: meta.kind,
            deprecated: meta.deprecated,
            blocks: []
          }
          currentEntry.members.push(currentMember)
          continue
        }

        if (currentMember !== null) {
          currentMember.blocks.push(block)
        } else if (currentEntry !== null) {
          currentEntry.blocks.push(block)
        } else {
          overviewBlocks.push(block)
        }
      }

      const firstOverviewPara = overviewBlocks.find((b) => b._tag === "Paragraph")
      const summary = firstOverviewPara && firstOverviewPara._tag === "Paragraph"
        ? firstSentence(inlineText(firstOverviewPara.content))
        : ""

      const overviewSlugger = createSlugger()
      const overviewHeadingIds = collectHeadings(overviewBlocks).map((h) =>
        overviewSlugger(inlineText(h.content).trim())
      )
      const overviewCodeBlocks = collectCodeBlocks(overviewBlocks).map((cb) =>
        highlight(cb.value, Option.getOrNull(cb.language))
      )

      const formatCategoryName = (rawName: string): string => {
        const trimmed = rawName.trim()
        if (trimmed === "") return trimmed
        return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
      }

      const toc: Array<TocEntry> = []
      const categories: Array<ModuleCategory> = []

      for (const rawCat of rawCategories) {
        const displayName = formatCategoryName(rawCat.name)
        toc.push({ id: rawCat.id, text: displayName, depth: 2, mono: false })
        const exportsList: Array<ModuleExport> = []

        for (const rawEntry of rawCat.entries) {
          toc.push({ id: rawEntry.id, text: rawEntry.name, depth: 3, mono: true })
          const finalized = finalizeEntryBlocks(rawEntry.blocks, relTsPath, highlight)

          const members: Array<ExportMember> = rawEntry.members.map((rawMember) => {
            const memberFinalized = finalizeEntryBlocks(rawMember.blocks, relTsPath, highlight)
            return {
              id: rawMember.id,
              name: rawMember.name,
              kind: rawMember.kind,
              deprecated: rawMember.deprecated,
              body: memberFinalized.body,
              codeBlocks: memberFinalized.codeBlocks,
              signature: memberFinalized.signature,
              sourceUrl: memberFinalized.sourceUrl,
              since: memberFinalized.since
            }
          })

          exportsList.push({
            id: rawEntry.id,
            name: rawEntry.name,
            kind: rawEntry.kind,
            deprecated: rawEntry.deprecated,
            body: finalized.body,
            codeBlocks: finalized.codeBlocks,
            signature: finalized.signature,
            sourceUrl: finalized.sourceUrl,
            since: finalized.since,
            members
          })

          searchIndex.push({
            id: `symbol:${slug}:${rawEntry.id}`,
            title: rawEntry.name,
            subtitle: `${name} · ${displayName}`,
            kind: "symbol",
            path: `/modules/${slug}`,
            hash: rawEntry.id,
            keywords: `${name} ${importPath} ${rawCat.name} ${rawEntry.kind ?? ""} ${finalized.summary}`
          })
        }

        categories.push({
          id: rawCat.id,
          name: displayName,
          exports: exportsList
        })
      }

      const importLine = `import { ${name} } from "${importPath}"`

      rawModules.push({
        slug,
        name,
        group,
        importPath,
        sourceUrl,
        summary,
        since: moduleSince,
        importCode: highlight(importLine, "ts"),
        overview: Markdown.encodeDocument({ blocks: overviewBlocks }),
        overviewCodeBlocks,
        overviewHeadingIds,
        categories,
        toc,
        prevSlug: null,
        nextSlug: null
      })
    }

    // 3. Sort modules by group order then alphabetically by name
    rawModules.sort((a, b) => groupRank(a.group) - groupRank(b.group) || a.name.localeCompare(b.name))

    // Wire prev/next slugs and assemble groups + lookup table
    const modulesBySlug: Record<string, ModulePageData> = {}
    const modules: Array<ModuleSummary> = []
    const groupMap = new Map<string, Array<ModuleSummary>>()

    for (let i = 0; i < rawModules.length; i++) {
      const mod = rawModules[i]
      const linked: ModulePageData = {
        ...mod,
        prevSlug: i > 0 ? rawModules[i - 1].slug : null,
        nextSlug: i < rawModules.length - 1 ? rawModules[i + 1].slug : null
      }
      modulesBySlug[mod.slug] = linked

      const summaryItem: ModuleSummary = {
        slug: mod.slug,
        name: mod.name,
        group: mod.group,
        importPath: mod.importPath,
        sourceUrl: mod.sourceUrl,
        summary: mod.summary,
        since: mod.since
      }
      modules.push(summaryItem)

      const list = groupMap.get(mod.group) ?? []
      list.push(summaryItem)
      groupMap.set(mod.group, list)

      searchIndex.push({
        id: `module:${mod.slug}`,
        title: mod.name,
        subtitle: `${mod.importPath} · module`,
        kind: "module",
        path: `/modules/${mod.slug}`,
        hash: null,
        keywords: `${mod.slug} ${mod.importPath} ${mod.summary}`
      })
    }

    const groups: Array<ModuleGroup> = Array.from(groupMap.entries())
      .sort(([a], [b]) => groupRank(a) - groupRank(b) || a.localeCompare(b))
      .map(([group, groupModules]) => ({
        id: group.replace(/\//g, "-"),
        label: group,
        importPath: group,
        modules: groupModules
      }))

    return {
      packageName: pkg.name,
      packageVersion: pkg.version,
      packageDescription: pkg.description,
      repoUrl,
      palette,
      guide,
      groups,
      modules,
      modulesBySlug,
      searchIndex
    }
  } finally {
    highlighter.dispose()
  }
}

export const docsPlugin = (repoRoot: string): Plugin => {
  let cached: Promise<DocsSiteData> | undefined
  let isBuild = false

  return {
    name: "kurogo:docs",
    sharedDuringBuild: true,
    configResolved(config) {
      isBuild = config.command === "build"
    },
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_VIRTUAL_ID : undefined
    },
    async load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) return
      const kurogoDir = path.join(repoRoot, "packages/kurogo")
      const readmePath = path.join(kurogoDir, "README.md")
      const modulesDir = path.join(kurogoDir, "docs/modules")
      this.addWatchFile(readmePath)
      if (fs.existsSync(modulesDir)) {
        for (const rel of fs.globSync("**/*.ts.md", { cwd: modulesDir })) {
          this.addWatchFile(path.join(modulesDir, rel))
        }
      }
      const data = isBuild
        ? await (cached ??= buildDocsSiteData(repoRoot))
        : await buildDocsSiteData(repoRoot)
      return `export const docsData = ${JSON.stringify(data)}\n`
    }
  }
}
