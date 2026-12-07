import * as fs from "node:fs"
import * as path from "node:path"

const pkgDir = path.resolve(import.meta.dirname, "..")
const docsDir = path.join(pkgDir, "docs")
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))
const docgenConfig = JSON.parse(fs.readFileSync(path.join(pkgDir, "docgen.json"), "utf8"))
const readme = fs.readFileSync(path.join(pkgDir, "README.md"), "utf8")

const homepage = docgenConfig.projectHomepage ?? "https://github.com/fiws/kurogo"
const theme = docgenConfig.theme ?? "mikearnaldi/just-the-docs"
const searchEnabled = docgenConfig.enableSearch ?? true

const indexMd = [
  "---",
  "title: Home",
  "nav_order: 1",
  "permalink: /",
  "---",
  "",
  "{% raw %}",
  readme.trimEnd(),
  "{% endraw %}",
  ""
].join("\n")

const configYml = [
  `title: ${pkg.name}`,
  `description: ${pkg.description}`,
  `remote_theme: ${theme}`,
  "",
  "plugins:",
  "  - jekyll-remote-theme",
  "",
  "# Enable or disable the site search",
  `search_enabled: ${searchEnabled}`,
  "",
  "# Aux links for the upper right navigation",
  "aux_links:",
  `  '${pkg.name} on GitHub':`,
  `    - '${homepage}'`,
  ""
].join("\n")

fs.writeFileSync(path.join(docsDir, "index.md"), indexMd)
fs.writeFileSync(path.join(docsDir, "_config.yml"), configYml)
