# `@ibsen/cdp-protocol`

Pre-generated, tree-shakeable Chrome DevTools Protocol (CDP) domain modules for
`@ibsen/cdp`, built from `devtools-protocol` via `@ibsen/cdp-generator`.

## Usage

Import individual domains directly for optimal tree-shaking:

```ts
import * as Page from "@ibsen/cdp-protocol/Page"
import * as Runtime from "@ibsen/cdp-protocol/Runtime"
import { Effect, Stream } from "effect"
import { CdpClient } from "@ibsen/cdp"

const program = Effect.gen(function*() {
  const client = yield* CdpClient.CdpClient
  const loads = yield* client.subscribe(Page.loadEventFired)
  yield* client.send(Page.enable)
  const nav = yield* client.send(Page.navigate, { url: "https://effect.website" })
  const loaded = yield* Stream.runHead(loads)
  const evalResult = yield* client.send(Runtime.evaluate, { expression: "document.title" })
  return { nav, loaded, evalResult }
})
```

## Updating the Protocol Snapshot

Bump the pinned `devtools-protocol` version in `package.json`, install, and
regenerate:

```sh
pnpm install
pnpm --filter @ibsen/cdp-protocol codegen
```
