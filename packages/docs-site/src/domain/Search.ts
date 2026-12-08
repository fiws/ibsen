import type { SearchItem } from "./DocsData.ts"

export interface SearchMatch {
  readonly item: SearchItem
  readonly score: number
}

const scoreItem = (item: SearchItem, query: string, tokens: ReadonlyArray<string>): number => {
  const titleLower = item.title.toLowerCase()
  const subtitleLower = item.subtitle.toLowerCase()
  const keywordsLower = item.keywords.toLowerCase()

  if (titleLower === query) {
    return item.kind === "module" ? 120 : 110
  }
  if (titleLower.startsWith(query)) {
    return item.kind === "module" ? 95 : 85
  }

  let score = 0
  for (const token of tokens) {
    if (titleLower.includes(token)) {
      score += titleLower.startsWith(token) ? 45 : 30
    } else if (subtitleLower.includes(token)) {
      score += 18
    } else if (keywordsLower.includes(token)) {
      score += 10
    } else {
      return 0
    }
  }

  if (item.kind === "module") score += 12
  if (item.kind === "guide") score += 6
  return score
}

export const searchDocs = (
  index: ReadonlyArray<SearchItem>,
  rawQuery: string,
  limit = 14
): ReadonlyArray<SearchItem> => {
  const query = rawQuery.trim().toLowerCase()
  if (query === "") {
    return index.filter((item) => item.kind === "module").slice(0, limit)
  }

  const tokens = query.split(/\s+/).filter((token) => token.length > 0)
  const matches: Array<SearchMatch> = []

  for (const item of index) {
    const score = scoreItem(item, query, tokens)
    if (score > 0) {
      matches.push({ item, score })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
  return matches.slice(0, limit).map((match) => match.item)
}
