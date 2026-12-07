# `kurogo` Examples

Runnable examples demonstrating `kurogo` against a locally launched headless Chromium instance (`--remote-debugging-pipe`).

## Prerequisites

- Chromium or Google Chrome installed (or set `CHROME_PATH=/path/to/chrome`).
- Run from the repository root with [`tsx`](https://tsx.is/) (using `tsconfig.tests.json` path mappings; if `tsx` is not installed globally/in the workspace, use `pnpm dlx tsx`):

```bash
pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/01-locators-and-extraction.ts
pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/02-network-interception-and-events.ts
pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/03-cdp-and-concurrent-pages.ts
```

## Examples

- `01-locators-and-extraction.ts`: Launches Chromium with `Chromium.layerLaunch`, opens an isolated page (`Page.withIsolated`, co-providing `Page | Frame`), drives a form with pipeable `Locator.*` actions and `Locator.describe`, decodes structured DOM state via unified `Page.evaluate(Schema, fn)`, and captures page and element PNG screenshots.
- `02-network-interception-and-events.ts`: Composes declarative `Intercept.all` (`mockHtml`, `route` with ambient Effect services and `Redacted` headers, `block`), `Dialog.layer`, and `Page.layerConsoleLogger` with `BrowserContext.withInitScript` and race-free `Page.expectEvent`.
- `03-cdp-and-concurrent-pages.ts`: Configures a pooled browser layer with `Chromium.layerPool`, `BrowserPool.withDefaultContext`, and `BrowserPool.withPageSetup`, runs isolated pages concurrently via `BrowserPool.withPage`, sends ambient `kurogo/cdp-protocol` commands with `Chromium.send`, renders PDFs, and recovers selectively from `TimeoutError` via `Effect.catchReason`.
