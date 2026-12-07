import * as Context from "effect/Context"
import type * as BrowserModule from "../Browser.ts"
import type * as BrowserContextModule from "../BrowserContext.ts"
import type * as BrowserPoolModule from "../BrowserPool.ts"
import type * as FrameModule from "../Frame.ts"
import type * as PageModule from "../Page.ts"

/** @internal */
export const BrowserTypeId = "~kurogo/Browser" as const

/** @internal */
export const BrowserContextTypeId = "~kurogo/BrowserContext" as const

/** @internal */
export const PageTypeId = "~kurogo/Page" as const

/** @internal */
export const FrameTypeId = "~kurogo/Frame" as const

/** @internal */
export const BrowserPoolTypeId = "~kurogo/BrowserPool" as const

/** @internal */
export const DownloadTypeId = "~kurogo/Download" as const

/** @internal */
export const FileChooserTypeId = "~kurogo/FileChooser" as const

/** @internal */
export const Browser: Context.Service<BrowserModule.Browser, BrowserModule.Browser> = Context.Service<
  BrowserModule.Browser
>("kurogo/Browser")

/** @internal */
export const BrowserContext: Context.Service<
  BrowserContextModule.BrowserContext,
  BrowserContextModule.BrowserContext
> = Context.Service<BrowserContextModule.BrowserContext>("kurogo/BrowserContext")

/** @internal */
export const Page: Context.Service<PageModule.Page, PageModule.Page> = Context.Service<PageModule.Page>(
  "kurogo/Page"
)

/** @internal */
export const Frame: Context.Service<FrameModule.Frame, FrameModule.Frame> = Context.Service<FrameModule.Frame>(
  "kurogo/Frame"
)

/** @internal */
export const BrowserPool: Context.Service<BrowserPoolModule.BrowserPool, BrowserPoolModule.BrowserPool> = Context
  .Service<BrowserPoolModule.BrowserPool>("kurogo/BrowserPool")
