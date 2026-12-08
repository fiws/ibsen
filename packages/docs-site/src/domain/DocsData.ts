import type * as Markdown from "effect/ui/html/Markdown"

export type TokenSpan = string | readonly [colorIndex: number, text: string]

export interface HighlightedCode {
  readonly language: string | null
  readonly lines: ReadonlyArray<ReadonlyArray<TokenSpan>>
}

export interface TocEntry {
  readonly id: string
  readonly text: string
  readonly depth: number
  readonly mono?: boolean
}

export interface GuidePageData {
  readonly title: string
  readonly description: string
  readonly document: Markdown.DocumentEncoded
  readonly headingIds: ReadonlyArray<string>
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly toc: ReadonlyArray<TocEntry>
}

export interface ExportMember {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly body: Markdown.DocumentEncoded
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly signature: HighlightedCode | null
  readonly sourceUrl: string | null
  readonly since: string | null
}

export interface ModuleExport {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly body: Markdown.DocumentEncoded
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly signature: HighlightedCode | null
  readonly sourceUrl: string | null
  readonly since: string | null
  readonly members: ReadonlyArray<ExportMember>
}

export interface ModuleCategory {
  readonly id: string
  readonly name: string
  readonly exports: ReadonlyArray<ModuleExport>
}

export interface ModuleSummary {
  readonly slug: string
  readonly name: string
  readonly group: string
  readonly importPath: string
  readonly sourceUrl: string
  readonly summary: string
  readonly since: string | null
}

export interface ModulePageData extends ModuleSummary {
  readonly importCode: HighlightedCode
  readonly overview: Markdown.DocumentEncoded
  readonly overviewCodeBlocks: ReadonlyArray<HighlightedCode>
  readonly overviewHeadingIds: ReadonlyArray<string>
  readonly categories: ReadonlyArray<ModuleCategory>
  readonly toc: ReadonlyArray<TocEntry>
  readonly prevSlug: string | null
  readonly nextSlug: string | null
}

export interface ModuleGroup {
  readonly id: string
  readonly label: string
  readonly importPath: string
  readonly modules: ReadonlyArray<ModuleSummary>
}

export interface SearchItem {
  readonly id: string
  readonly title: string
  readonly subtitle: string
  readonly kind: "guide" | "module" | "symbol"
  readonly path: string
  readonly hash: string | null
  readonly keywords: string
}

export interface DocsSiteData {
  readonly packageName: string
  readonly packageVersion: string
  readonly packageDescription: string
  readonly repoUrl: string
  readonly palette: ReadonlyArray<string>
  readonly guide: GuidePageData
  readonly groups: ReadonlyArray<ModuleGroup>
  readonly modules: ReadonlyArray<ModuleSummary>
  readonly modulesBySlug: Readonly<Record<string, ModulePageData>>
  readonly searchIndex: ReadonlyArray<SearchItem>
}
