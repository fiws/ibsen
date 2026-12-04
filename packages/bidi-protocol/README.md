# `@ibsen/bidi-protocol`

Pre-generated, tree-shakeable W3C WebDriver BiDi module types and command/event
descriptors for `@ibsen/bidi`, built from pinned W3C WebDriver BiDi and
Permissions CDDL specifications via `@ibsen/bidi-generator`.

## Usage

Import individual modules directly for optimal tree-shaking:

```ts
import * as BrowsingContext from "@ibsen/bidi-protocol/BrowsingContext"
import * as Script from "@ibsen/bidi-protocol/Script"
import * as Session from "@ibsen/bidi-protocol/Session"
import { Effect, Stream } from "effect"
import { BidiClient } from "@ibsen/bidi"

const program = Effect.gen(function*() {
  const client = yield* BidiClient.BidiClient
  const loads = yield* client.subscribe(BrowsingContext.load)
  yield* client.send(Session.subscribe, { events: ["browsingContext.load"] })
  const { context } = yield* client.send(BrowsingContext.create, { type: "tab" })
  const nav = yield* client.send(BrowsingContext.navigate, {
    context,
    url: "https://effect.website",
    wait: "complete"
  })
  const loaded = yield* Stream.runHead(loads)
  const evalResult = yield* client.send(Script.evaluate, {
    expression: "document.title",
    target: { context },
    awaitPromise: true
  })
  return { nav, loaded, evalResult }
})
```

## Updating the Protocol Snapshot

Update the pinned CDDL files under `spec/` (see `THIRD_PARTY_NOTICES.md`) and
regenerate:

```sh
pnpm --filter @ibsen/bidi-protocol codegen
```
