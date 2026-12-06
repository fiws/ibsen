import type * as BidiClient from "@ibsen/bidi/BidiClient"
import type * as CdpClient from "@ibsen/cdp/CdpClient"
import * as Effect from "effect/Effect"
import * as Inspectable from "effect/Inspectable"
import * as Pipeable from "effect/Pipeable"
import type * as Scope from "effect/Scope"
import type * as Browser from "../Browser.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as Download from "../Download.ts"
import type * as FileChooser from "../FileChooser.ts"
import type * as Frame from "../Frame.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalLifecycle from "./lifecycle.ts"
import * as InternalServices from "./services.ts"

const readDriverId = (self: unknown, symbol: symbol): unknown =>
  (self as Record<symbol, { readonly id?: unknown } | undefined>)[symbol]?.id

const BrowserProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "ibsen/Browser" }
  }
}

const BrowserContextProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: unknown): unknown {
    return {
      _id: "ibsen/BrowserContext",
      id: readDriverId(this, InternalDrivers.ContextDriverSymbol)
    }
  }
}

const FrameProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: unknown): unknown {
    return {
      _id: "ibsen/Frame",
      id: readDriverId(this, InternalDrivers.FrameDriverSymbol)
    }
  }
}

const PageProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: unknown): unknown {
    return {
      _id: "ibsen/Page",
      id: readDriverId(this, InternalDrivers.PageDriverSymbol)
    }
  }
}

const BrowserPoolProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "ibsen/BrowserPool" }
  }
}

const DownloadProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: Download.Download): unknown {
    return {
      _id: "ibsen/Download",
      id: this.id,
      url: this.url,
      suggestedFilename: this.suggestedFilename
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const FileChooserProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: FileChooser.FileChooser): unknown {
    return {
      _id: "ibsen/FileChooser",
      isMultiple: this.isMultiple
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

/** @internal */
export const makeBrowserHandle = (driver: InternalDrivers.BrowserDriver): Browser.Browser => {
  const handle = Object.create(BrowserProto)
  handle[InternalServices.BrowserTypeId] = InternalServices.BrowserTypeId
  handle[InternalDrivers.BrowserDriverSymbol] = driver
  return handle
}

/** @internal */
export const makeBrowserContextHandle = (
  driver: InternalDrivers.BrowserContextDriver
): BrowserContext.BrowserContext => {
  const handle = Object.create(BrowserContextProto)
  handle[InternalServices.BrowserContextTypeId] = InternalServices.BrowserContextTypeId
  handle[InternalDrivers.ContextDriverSymbol] = driver
  return handle
}

/** @internal */
export const makePageHandle = (driver: InternalDrivers.PageDriver): Page.Page => {
  const handle = Object.create(PageProto)
  handle[InternalServices.PageTypeId] = InternalServices.PageTypeId
  handle[InternalDrivers.PageDriverSymbol] = driver
  return handle
}

/** @internal */
export const makeFrameHandle = (driver: InternalDrivers.FrameDriver): Frame.Frame => {
  const handle = Object.create(FrameProto)
  handle[InternalServices.FrameTypeId] = InternalServices.FrameTypeId
  handle[InternalDrivers.FrameDriverSymbol] = driver
  return handle
}

/** @internal */
export const makeBrowserPoolHandle = (driver: InternalDrivers.BrowserPoolDriver): BrowserPool.BrowserPool => {
  const handle = Object.create(BrowserPoolProto)
  handle[InternalServices.BrowserPoolTypeId] = InternalServices.BrowserPoolTypeId
  handle[InternalDrivers.PoolDriverSymbol] = driver
  return handle
}

/** @internal */
export const makeDownloadHandle = (driver: InternalDrivers.DownloadDriver): Download.Download => {
  const handle = Object.create(DownloadProto)
  handle[InternalServices.DownloadTypeId] = InternalServices.DownloadTypeId
  handle[InternalDrivers.DownloadDriverSymbol] = driver
  handle.id = driver.id
  handle.url = driver.url
  handle.suggestedFilename = driver.suggestedFilename
  handle.page = driver.page
  return handle
}

/** @internal */
export const makeFileChooserHandle = (driver: InternalDrivers.FileChooserDriver): FileChooser.FileChooser => {
  const handle = Object.create(FileChooserProto)
  handle[InternalServices.FileChooserTypeId] = InternalServices.FileChooserTypeId
  handle[InternalDrivers.FileChooserDriverSymbol] = driver
  handle.isMultiple = driver.isMultiple
  handle.page = driver.page
  handle.frame = driver.frame
  return handle
}

/** @internal */
export const wrapContextHandle = (
  base: BrowserContext.BrowserContext,
  options: {
    readonly getBrowser?: (() => Browser.Browser) | undefined
    readonly pageSetups?: ReadonlyArray<InternalDrivers.PageSetupEffect> | undefined
  }
): BrowserContext.BrowserContext => {
  const pageSetups = options.pageSetups ?? []
  const getBrowser = options.getBrowser
  if (getBrowser === undefined && pageSetups.length === 0) return base
  const baseDriver = InternalDrivers.getContextDriver(base)
  const newPage = pageSetups.length === 0
    ? baseDriver.newPage
    : InternalLifecycle.isolateScope(
      Effect.tap(baseDriver.newPage, (page) => InternalDrivers.runPageSetups(page, pageSetups))
    )
  const wrappedDriver: InternalDrivers.BrowserContextDriver = {
    ...baseDriver,
    get browser() {
      return getBrowser !== undefined ? getBrowser() : baseDriver.browser
    },
    newPage
  }
  return makeBrowserContextHandle(wrappedDriver)
}

/** @internal */
export interface BrowserViewConfig {
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
  readonly contextSetups: ReadonlyArray<InternalDrivers.ContextSetupEffect>
  readonly pageSetups: ReadonlyArray<InternalDrivers.PageSetupEffect>
}

/** @internal */
export const makeBrowserView = (options: {
  readonly version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError>
  readonly defaultContext: BrowserContext.BrowserContext
  readonly contexts: Effect.Effect<ReadonlyArray<BrowserContext.BrowserContext>, BrowserError.BrowserError>
  readonly contextInfos: Effect.Effect<ReadonlyArray<InternalDrivers.ContextInfoRecord>, BrowserError.BrowserError>
  readonly createContext: (
    view: Browser.Browser,
    config: BrowserViewConfig,
    contextOptions?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
  readonly cdpClient?: CdpClient.CdpClient | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
}): Browser.Browser => {
  const build = (config: BrowserViewConfig, isBase: boolean): Browser.Browser => {
    let view!: Browser.Browser

    const newContext = (
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope> =>
      options.createContext(view, config, contextOptions)

    const newPage = (
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> =>
      InternalLifecycle.isolateScope(
        Effect.flatMap(newContext(contextOptions), (ctx) => InternalDrivers.getContextDriver(ctx).newPage)
      )

    const defaultContext = isBase && config.pageSetups.length === 0
      ? options.defaultContext
      : wrapContextHandle(options.defaultContext, {
        getBrowser: () => view,
        pageSetups: config.pageSetups
      })

    const driver: InternalDrivers.BrowserDriver = {
      version: options.version,
      defaultContext,
      contexts: options.contexts,
      contextInfos: options.contextInfos,
      newContext,
      newPage,
      withDefaultContext: (defaults) =>
        build(
          {
            ...config,
            defaultContext: InternalDrivers.mergeContextOptions(config.defaultContext, defaults)
          },
          false
        ),
      withContextSetup: (setup) =>
        build(
          {
            ...config,
            contextSetups: [...config.contextSetups, setup]
          },
          false
        ),
      withPageSetup: (setup) =>
        build(
          {
            ...config,
            pageSetups: [...config.pageSetups, setup]
          },
          false
        ),
      ...(options.cdpClient !== undefined ? { cdpClient: options.cdpClient } : {}),
      ...(options.bidiClient !== undefined ? { bidiClient: options.bidiClient } : {})
    }

    view = makeBrowserHandle(driver)
    return view
  }

  return build({ contextSetups: [], pageSetups: [] }, true)
}
