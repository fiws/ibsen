import * as Context from "effect/Context"
import type * as BrowserModule from "../Browser.ts"
import type * as BrowserContextModule from "../BrowserContext.ts"
import type * as BrowserPoolModule from "../BrowserPool.ts"
import type * as FrameModule from "../Frame.ts"
import type * as PageModule from "../Page.ts"

/** @internal */
export const BrowserTypeId = "~ibsen/Browser" as const

/** @internal */
export const BrowserContextTypeId = "~ibsen/BrowserContext" as const

/** @internal */
export const PageTypeId = "~ibsen/Page" as const

/** @internal */
export const FrameTypeId = "~ibsen/Frame" as const

/** @internal */
export const BrowserPoolTypeId = "~ibsen/BrowserPool" as const

/** @internal */
export const DownloadTypeId = "~ibsen/Download" as const

/** @internal */
export const FileChooserTypeId = "~ibsen/FileChooser" as const

/** @internal */
export const Browser: Context.Service<BrowserModule.Browser, BrowserModule.Browser> = Context.Service<
  BrowserModule.Browser
>("ibsen/Browser")

/** @internal */
export const BrowserContext: Context.Service<
  BrowserContextModule.BrowserContext,
  BrowserContextModule.BrowserContext
> = Context.Service<BrowserContextModule.BrowserContext>("ibsen/BrowserContext")

/** @internal */
export const Page: Context.Service<PageModule.Page, PageModule.Page> = Context.Service<PageModule.Page>(
  "ibsen/Page"
)

/** @internal */
export const Frame: Context.Service<FrameModule.Frame, FrameModule.Frame> = Context.Service<FrameModule.Frame>(
  "ibsen/Frame"
)

/** @internal */
export const BrowserPool: Context.Service<BrowserPoolModule.BrowserPool, BrowserPoolModule.BrowserPool> = Context
  .Service<BrowserPoolModule.BrowserPool>("ibsen/BrowserPool")
