# `@kurogo/cdp-generator`

Generates typed, tree-shakeable TypeScript modules for `kurogo/cdp` from Chrome
DevTools Protocol JSON specifications (`browser_protocol.json`,
`js_protocol.json`, or a live browser's `/json/protocol` endpoint).

## CLI Usage

Generate from local `devtools-protocol` JSON files:

```sh
cdpgen \
  --input node_modules/devtools-protocol/json/browser_protocol.json \
  --input node_modules/devtools-protocol/json/js_protocol.json \
  --domains Page,Network,Runtime,Target \
  --out src/cdp
```

Generate directly from a running Chromium instance:

```sh
cdpgen --url http://127.0.0.1:9222 --domains Page,Target --out src/cdp
```

Verify checked-in files are up to date in CI:

```sh
cdpgen --input browser_protocol.json --input js_protocol.json --out src/cdp --check
```

## Generated Output

Each domain becomes its own TypeScript module (`Page.ts`, `Network.ts`, ...)
exporting:

- Plain `export interface` / `export type` declarations (using `import type`
  across domains, so cyclic CDP domains introduce zero runtime circular
  imports)
- Lightweight `Cdp.command(...)` and `Cdp.event(...)` descriptors compatible
  with `CdpClient.send`, `CdpClient.events`, and `CdpClient.subscribe`
- When `--domains` is specified, transitively referenced non-requested domains
  are emitted as type-only modules containing only the referenced types
