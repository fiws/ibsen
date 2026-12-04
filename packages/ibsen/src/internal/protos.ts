import * as Effect from "effect/Effect"
import * as Inspectable from "effect/Inspectable"
import * as Pipeable from "effect/Pipeable"
import type * as Browser from "../Browser.ts"
import type * as BrowserContext from "../BrowserContext.ts"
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
