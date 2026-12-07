import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Redacted from "effect/Redacted"
import type * as BrowserError from "../../BrowserError.ts"
import * as Input from "../../cdp-protocol/Input.ts"
import type * as CdpClient from "../../cdp/CdpClient.ts"
import type * as Locator from "../../Locator.ts"
import type * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as CdpErrors from "./errors.ts"

interface KeyDefinition {
  readonly code: string
  readonly key: string
  readonly keyCode: number
  readonly text?: string | undefined
  readonly shiftKey?: string | undefined
  readonly location?: number | undefined
}

const KEY_DEFINITIONS: Readonly<Record<string, KeyDefinition>> = {
  Cancel: { code: "Cancel", key: "Cancel", keyCode: 3 },
  Help: { code: "Help", key: "Help", keyCode: 6 },
  Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
  Tab: { code: "Tab", key: "Tab", keyCode: 9 },
  "\t": { code: "Tab", key: "Tab", keyCode: 9 },
  Clear: { code: "Clear", key: "Clear", keyCode: 12 },
  Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  Return: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  "\r": { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  "\n": { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  Shift: { code: "ShiftLeft", key: "Shift", keyCode: 16, location: 1 },
  ShiftLeft: { code: "ShiftLeft", key: "Shift", keyCode: 16, location: 1 },
  ShiftRight: { code: "ShiftRight", key: "Shift", keyCode: 16, location: 2 },
  Control: { code: "ControlLeft", key: "Control", keyCode: 17, location: 1 },
  ControlLeft: { code: "ControlLeft", key: "Control", keyCode: 17, location: 1 },
  ControlRight: { code: "ControlRight", key: "Control", keyCode: 17, location: 2 },
  Alt: { code: "AltLeft", key: "Alt", keyCode: 18, location: 1 },
  AltLeft: { code: "AltLeft", key: "Alt", keyCode: 18, location: 1 },
  AltRight: { code: "AltRight", key: "Alt", keyCode: 18, location: 2 },
  Pause: { code: "Pause", key: "Pause", keyCode: 19 },
  CapsLock: { code: "CapsLock", key: "CapsLock", keyCode: 20 },
  Escape: { code: "Escape", key: "Escape", keyCode: 27 },
  Space: { code: "Space", key: " ", keyCode: 32, text: " " },
  " ": { code: "Space", key: " ", keyCode: 32, text: " " },
  PageUp: { code: "PageUp", key: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", key: "PageDown", keyCode: 34 },
  End: { code: "End", key: "End", keyCode: 35 },
  Home: { code: "Home", key: "Home", keyCode: 36 },
  ArrowLeft: { code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", key: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
  PrintScreen: { code: "PrintScreen", key: "PrintScreen", keyCode: 44 },
  Insert: { code: "Insert", key: "Insert", keyCode: 45 },
  Delete: { code: "Delete", key: "Delete", keyCode: 46 },
  Meta: { code: "MetaLeft", key: "Meta", keyCode: 91, location: 1 },
  MetaLeft: { code: "MetaLeft", key: "Meta", keyCode: 91, location: 1 },
  MetaRight: { code: "MetaRight", key: "Meta", keyCode: 92, location: 2 },
  ContextMenu: { code: "ContextMenu", key: "ContextMenu", keyCode: 93 },
  Numpad0: { code: "Numpad0", key: "0", keyCode: 96, text: "0", location: 3 },
  Numpad1: { code: "Numpad1", key: "1", keyCode: 97, text: "1", location: 3 },
  Numpad2: { code: "Numpad2", key: "2", keyCode: 98, text: "2", location: 3 },
  Numpad3: { code: "Numpad3", key: "3", keyCode: 99, text: "3", location: 3 },
  Numpad4: { code: "Numpad4", key: "4", keyCode: 100, text: "4", location: 3 },
  Numpad5: { code: "Numpad5", key: "5", keyCode: 101, text: "5", location: 3 },
  Numpad6: { code: "Numpad6", key: "6", keyCode: 102, text: "6", location: 3 },
  Numpad7: { code: "Numpad7", key: "7", keyCode: 103, text: "7", location: 3 },
  Numpad8: { code: "Numpad8", key: "8", keyCode: 104, text: "8", location: 3 },
  Numpad9: { code: "Numpad9", key: "9", keyCode: 105, text: "9", location: 3 },
  NumpadMultiply: { code: "NumpadMultiply", key: "*", keyCode: 106, text: "*", location: 3 },
  NumpadAdd: { code: "NumpadAdd", key: "+", keyCode: 107, text: "+", location: 3 },
  NumpadSubtract: { code: "NumpadSubtract", key: "-", keyCode: 109, text: "-", location: 3 },
  NumpadDecimal: { code: "NumpadDecimal", key: ".", keyCode: 110, text: ".", location: 3 },
  NumpadDivide: { code: "NumpadDivide", key: "/", keyCode: 111, text: "/", location: 3 },
  NumpadEnter: { code: "NumpadEnter", key: "Enter", keyCode: 13, text: "\r", location: 3 },
  F1: { code: "F1", key: "F1", keyCode: 112 },
  F2: { code: "F2", key: "F2", keyCode: 113 },
  F3: { code: "F3", key: "F3", keyCode: 114 },
  F4: { code: "F4", key: "F4", keyCode: 115 },
  F5: { code: "F5", key: "F5", keyCode: 116 },
  F6: { code: "F6", key: "F6", keyCode: 117 },
  F7: { code: "F7", key: "F7", keyCode: 118 },
  F8: { code: "F8", key: "F8", keyCode: 119 },
  F9: { code: "F9", key: "F9", keyCode: 120 },
  F10: { code: "F10", key: "F10", keyCode: 121 },
  F11: { code: "F11", key: "F11", keyCode: 122 },
  F12: { code: "F12", key: "F12", keyCode: 123 },
  NumLock: { code: "NumLock", key: "NumLock", keyCode: 144 },
  ScrollLock: { code: "ScrollLock", key: "ScrollLock", keyCode: 145 },
  Semicolon: { code: "Semicolon", key: ";", shiftKey: ":", keyCode: 186, text: ";" },
  ";": { code: "Semicolon", key: ";", shiftKey: ":", keyCode: 186, text: ";" },
  ":": { code: "Semicolon", key: ":", keyCode: 186, text: ":" },
  Equal: { code: "Equal", key: "=", shiftKey: "+", keyCode: 187, text: "=" },
  "=": { code: "Equal", key: "=", shiftKey: "+", keyCode: 187, text: "=" },
  "+": { code: "Equal", key: "+", keyCode: 187, text: "+" },
  Comma: { code: "Comma", key: ",", shiftKey: "<", keyCode: 188, text: "," },
  ",": { code: "Comma", key: ",", shiftKey: "<", keyCode: 188, text: "," },
  "<": { code: "Comma", key: "<", keyCode: 188, text: "<" },
  Minus: { code: "Minus", key: "-", shiftKey: "_", keyCode: 189, text: "-" },
  "-": { code: "Minus", key: "-", shiftKey: "_", keyCode: 189, text: "-" },
  _: { code: "Minus", key: "_", keyCode: 189, text: "_" },
  Period: { code: "Period", key: ".", shiftKey: ">", keyCode: 190, text: "." },
  ".": { code: "Period", key: ".", shiftKey: ">", keyCode: 190, text: "." },
  ">": { code: "Period", key: ">", keyCode: 190, text: ">" },
  Slash: { code: "Slash", key: "/", shiftKey: "?", keyCode: 191, text: "/" },
  "/": { code: "Slash", key: "/", shiftKey: "?", keyCode: 191, text: "/" },
  "?": { code: "Slash", key: "?", keyCode: 191, text: "?" },
  Backquote: { code: "Backquote", key: "`", shiftKey: "~", keyCode: 192, text: "`" },
  "`": { code: "Backquote", key: "`", shiftKey: "~", keyCode: 192, text: "`" },
  "~": { code: "Backquote", key: "~", keyCode: 192, text: "~" },
  BracketLeft: { code: "BracketLeft", key: "[", shiftKey: "{", keyCode: 219, text: "[" },
  "[": { code: "BracketLeft", key: "[", shiftKey: "{", keyCode: 219, text: "[" },
  "{": { code: "BracketLeft", key: "{", keyCode: 219, text: "{" },
  Backslash: { code: "Backslash", key: "\\", shiftKey: "|", keyCode: 220, text: "\\" },
  "\\": { code: "Backslash", key: "\\", shiftKey: "|", keyCode: 220, text: "\\" },
  "|": { code: "Backslash", key: "|", keyCode: 220, text: "|" },
  BracketRight: { code: "BracketRight", key: "]", shiftKey: "}", keyCode: 221, text: "]" },
  "]": { code: "BracketRight", key: "]", shiftKey: "}", keyCode: 221, text: "]" },
  "}": { code: "BracketRight", key: "}", keyCode: 221, text: "}" },
  Quote: { code: "Quote", key: "'", shiftKey: "\"", keyCode: 222, text: "'" },
  "'": { code: "Quote", key: "'", shiftKey: "\"", keyCode: 222, text: "'" },
  "\"": { code: "Quote", key: "\"", keyCode: 222, text: "\"" },
  "!": { code: "Digit1", key: "!", keyCode: 49, text: "!" },
  "@": { code: "Digit2", key: "@", keyCode: 50, text: "@" },
  "#": { code: "Digit3", key: "#", keyCode: 51, text: "#" },
  $: { code: "Digit4", key: "$", keyCode: 52, text: "$" },
  "%": { code: "Digit5", key: "%", keyCode: 53, text: "%" },
  "^": { code: "Digit6", key: "^", keyCode: 54, text: "^" },
  "&": { code: "Digit7", key: "&", keyCode: 55, text: "&" },
  "*": { code: "Digit8", key: "*", keyCode: 56, text: "*" },
  "(": { code: "Digit9", key: "(", keyCode: 57, text: "(" },
  ")": { code: "Digit0", key: ")", keyCode: 48, text: ")" }
}

const DIGIT_SHIFT_KEYS = ")!@#$%^&*("

const describeKey = (key: string): KeyDefinition => {
  if (key === "ControlOrMeta") {
    return InternalJs.isDarwin() ? KEY_DEFINITIONS.Meta : KEY_DEFINITIONS.Control
  }
  if (Object.hasOwn(KEY_DEFINITIONS, key)) {
    return KEY_DEFINITIONS[key]
  }
  const keyCodeMatch = /^Key([A-Z])$/.exec(key)
  if (keyCodeMatch !== null) {
    const upper = keyCodeMatch[1]
    const lower = upper.toLowerCase()
    return { code: key, key: lower, shiftKey: upper, keyCode: upper.charCodeAt(0), text: lower }
  }
  const digitCodeMatch = /^Digit([0-9])$/.exec(key)
  if (digitCodeMatch !== null) {
    const digit = digitCodeMatch[1]
    return {
      code: key,
      key: digit,
      shiftKey: DIGIT_SHIFT_KEYS[Number(digit)],
      keyCode: digit.charCodeAt(0),
      text: digit
    }
  }
  if (/^[a-zA-Z]$/.test(key)) {
    const upper = key.toUpperCase()
    return key === upper
      ? { code: `Key${upper}`, key, keyCode: upper.charCodeAt(0), text: key }
      : { code: `Key${upper}`, key, shiftKey: upper, keyCode: upper.charCodeAt(0), text: key }
  }
  if (/^[0-9]$/.test(key)) {
    return {
      code: `Digit${key}`,
      key,
      shiftKey: DIGIT_SHIFT_KEYS[Number(key)],
      keyCode: key.charCodeAt(0),
      text: key
    }
  }
  if (Array.from(key).length === 1) {
    return { code: "", key, keyCode: 0, text: key }
  }
  return { code: key, key, keyCode: 0 }
}

const modifierBitForCode = (code: string): number => {
  switch (code) {
    case "AltLeft":
    case "AltRight":
      return 1
    case "ControlLeft":
    case "ControlRight":
      return 2
    case "MetaLeft":
    case "MetaRight":
      return 4
    case "ShiftLeft":
    case "ShiftRight":
      return 8
    default:
      return 0
  }
}

const buttonToButtonsBit = (button: Locator.MouseButton): number => {
  switch (button) {
    case "left":
      return 1
    case "right":
      return 2
    case "middle":
      return 4
  }
}

const modifiersBitmask = (modifiers?: ReadonlyArray<Locator.Modifier> | undefined): number => {
  if (modifiers === undefined) return 0
  let mask = 0
  for (const mod of modifiers) {
    switch (mod) {
      case "Alt":
        mask |= 1
        break
      case "Control":
        mask |= 2
        break
      case "ControlOrMeta":
        mask |= InternalJs.isDarwin() ? 4 : 2
        break
      case "Meta":
        mask |= 4
        break
      case "Shift":
        mask |= 8
        break
    }
  }
  return mask
}

const sendEventsPipelined = (
  events: ReadonlyArray<Effect.Effect<void, BrowserError.BrowserError>>
): Effect.Effect<void, BrowserError.BrowserError> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const fibers: Array<Fiber.Fiber<void, BrowserError.BrowserError>> = new Array(events.length)
      for (let i = 0; i < events.length; i++) {
        fibers[i] = yield* Effect.forkChild(restore(events[i]), { startImmediately: true })
      }
      const awaitAll = Effect.gen(function*() {
        let firstFailure: Exit.Failure<void, BrowserError.BrowserError> | undefined = undefined
        for (let i = 0; i < fibers.length; i++) {
          const exit = yield* Fiber.await(fibers[i])
          if (Exit.isFailure(exit) && firstFailure === undefined) {
            firstFailure = exit
          }
        }
        if (firstFailure !== undefined) {
          return yield* Effect.failCause(firstFailure.cause)
        }
      })
      yield* restore(awaitAll).pipe(
        Effect.onInterrupt(() => Fiber.interruptAll(fibers))
      )
    })
  )

// Pipeline mouseMoved + mousePressed + mouseReleased in strict FIFO wire order so
// Chromium flushes the coalesced mouseMoved immediately instead of waiting for the
// next 60Hz BeginMainFrame (~16.7ms).
const buildPipelinedClickEvents = (
  cdp: CdpClient.CdpSession,
  options: {
    readonly x: number
    readonly y: number
    readonly button: Locator.MouseButton
    readonly clickCount: number
    readonly baseButtons?: number | undefined
    readonly modifiers?: number | undefined
    readonly onMove?: (() => void) | undefined
    readonly onPress?: (() => void) | undefined
    readonly onRelease?: (() => void) | undefined
  }
): Array<Effect.Effect<void, BrowserError.BrowserError>> => {
  const { button, clickCount, modifiers, onMove, onPress, onRelease, x, y } = options
  const tapSync =
    (fn: (() => void) | undefined) =>
    (eff: Effect.Effect<void, BrowserError.BrowserError>): Effect.Effect<void, BrowserError.BrowserError> =>
      fn === undefined ? eff : Effect.tap(eff, () => Effect.sync(fn))
  const base = options.baseButtons ?? 0
  const bit = buttonToButtonsBit(button)
  const pressedMask = base | bit
  const releasedMask = base & ~bit
  const modField = modifiers !== undefined ? { modifiers } : {}
  const events: Array<Effect.Effect<void, BrowserError.BrowserError>> = [
    cdp.send(Input.dispatchMouseEvent, {
      type: "mouseMoved",
      x,
      y,
      ...(options.baseButtons !== undefined ? { buttons: options.baseButtons } : {}),
      ...modField
    }).pipe(CdpErrors.mapCdpError, tapSync(onMove))
  ]
  for (let i = 1; i <= clickCount; i++) {
    events.push(
      cdp.send(Input.dispatchMouseEvent, {
        type: "mousePressed",
        x,
        y,
        button,
        buttons: pressedMask,
        clickCount: i,
        ...modField
      }).pipe(CdpErrors.mapCdpError, tapSync(onPress)),
      cdp.send(Input.dispatchMouseEvent, {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: releasedMask,
        clickCount: i,
        ...modField
      }).pipe(CdpErrors.mapCdpError, tapSync(onRelease))
    )
  }
  return events
}

/** @internal */
export const dispatchClickAt = (
  cdp: CdpClient.CdpSession
) =>
  Effect.fnUntraced(function*(
    point: Locator.Point,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const button = options?.button ?? "left"
    const clickCount = options?.clickCount ?? 1
    const modifiers = modifiersBitmask(options?.modifiers)

    if (options?.delay === undefined) {
      yield* sendEventsPipelined(
        buildPipelinedClickEvents(cdp, { x: point.x, y: point.y, button, clickCount, modifiers })
      )
      return
    }

    yield* cdp.send(Input.dispatchMouseEvent, {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      modifiers
    }).pipe(CdpErrors.mapCdpError)

    for (let i = 1; i <= clickCount; i++) {
      yield* InternalLifecycle.pressWithDelay({
        down: cdp.send(Input.dispatchMouseEvent, {
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button,
          buttons: buttonToButtonsBit(button),
          clickCount: i,
          modifiers
        }).pipe(CdpErrors.mapCdpError),
        up: cdp.send(Input.dispatchMouseEvent, {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button,
          buttons: 0,
          clickCount: i,
          modifiers
        }).pipe(CdpErrors.mapCdpError),
        delay: options.delay
      })
    }
  })

/** @internal */
export const dispatchHoverAt = (
  cdp: CdpClient.CdpSession
) =>
(
  point: Locator.Point,
  options?: {
    readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError> =>
  cdp.send(Input.dispatchMouseEvent, {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    modifiers: modifiersBitmask(options?.modifiers)
  }).pipe(CdpErrors.mapCdpError)

/** @internal */
export const makeKeyboard = (
  cdp: CdpClient.CdpSession,
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.void
): InternalDrivers.KeyboardDriver => {
  const heldModifierCodes = new Set<string>()

  const getModifiersMask = (excludeCode?: string | undefined): number => {
    let mask = 0
    for (const code of heldModifierCodes) {
      if (code === excludeCode) continue
      mask |= modifierBitForCode(code)
    }
    return mask
  }

  const down = (key: string): Effect.Effect<void, BrowserError.BrowserError> => {
    const desc = describeKey(key)
    const modBit = modifierBitForCode(desc.code)
    return ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const modifiers = getModifiersMask() | modBit
          const shifted = (modifiers & 8) !== 0 && desc.shiftKey !== undefined
          const effectiveKey = shifted ? desc.shiftKey! : desc.key
          const baseText = shifted ? desc.shiftKey : desc.text
          const text = (modifiers & ~8) !== 0 ? undefined : baseText
          return cdp.send(Input.dispatchKeyEvent, {
            type: baseText !== undefined ? "keyDown" : "rawKeyDown",
            modifiers,
            key: effectiveKey,
            code: desc.code,
            windowsVirtualKeyCode: desc.keyCode,
            ...(desc.location !== undefined ? { location: desc.location } : {}),
            ...(text !== undefined ? { text } : {}),
            ...(baseText !== undefined ? { unmodifiedText: baseText } : {})
          }).pipe(
            CdpErrors.mapCdpError,
            Effect.tap(() =>
              Effect.sync(() => {
                if (modBit !== 0) heldModifierCodes.add(desc.code)
              })
            )
          )
        })
      )
    )
  }

  const up = (key: string): Effect.Effect<void, BrowserError.BrowserError> => {
    const desc = describeKey(key)
    const modBit = modifierBitForCode(desc.code)
    return ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const modifiers = getModifiersMask(modBit !== 0 ? desc.code : undefined)
          const shifted = (modifiers & 8) !== 0 && desc.shiftKey !== undefined
          const effectiveKey = shifted ? desc.shiftKey! : desc.key
          return cdp.send(Input.dispatchKeyEvent, {
            type: "keyUp",
            modifiers,
            key: effectiveKey,
            code: desc.code,
            windowsVirtualKeyCode: desc.keyCode,
            ...(desc.location !== undefined ? { location: desc.location } : {})
          }).pipe(
            CdpErrors.mapCdpError,
            Effect.tap(() =>
              Effect.sync(() => {
                if (modBit !== 0) heldModifierCodes.delete(desc.code)
              })
            )
          )
        })
      )
    )
  }

  const press = (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    InternalLifecycle.pressWithDelay({
      down: down(key),
      up: up(key),
      delay: options?.delay
    })

  const type = Effect.fnUntraced(function*(
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* ensureOpen
    const raw = InternalEncoding.revealSecret(text)
    for (const ch of raw) {
      yield* press(ch, options)
    }
  })

  const insertText = (text: string | Redacted.Redacted<string>): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        cdp.send(Input.insertText, { text: InternalEncoding.revealSecret(text) }).pipe(CdpErrors.mapCdpError)
      )
    )

  return { press, type, insertText, down, up }
}

/** @internal */
export const makeMouse = (
  cdp: CdpClient.CdpSession,
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.void
): InternalDrivers.MouseDriver => {
  let currentX = 0
  let currentY = 0
  const pressedButtons = new Set<Locator.MouseButton>()

  const getButtonsMask = (): number => {
    let mask = 0
    for (const btn of pressedButtons) {
      mask |= buttonToButtonsBit(btn)
    }
    return mask
  }

  const move = Effect.fnUntraced(function*(
    x: number,
    y: number,
    options?: { readonly steps?: number | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* ensureOpen
    const steps = Math.max(1, options?.steps ?? 1)
    const startX = currentX
    const startY = currentY
    for (let i = 1; i <= steps; i++) {
      const nextX = startX + ((x - startX) * i) / steps
      const nextY = startY + ((y - startY) * i) / steps
      yield* cdp.send(Input.dispatchMouseEvent, {
        type: "mouseMoved",
        x: nextX,
        y: nextY,
        buttons: getButtonsMask()
      }).pipe(CdpErrors.mapCdpError)
      currentX = nextX
      currentY = nextY
    }
  })

  const down = (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const button = options?.button ?? "left"
          const buttons = getButtonsMask() | buttonToButtonsBit(button)
          return cdp.send(Input.dispatchMouseEvent, {
            type: "mousePressed",
            x: currentX,
            y: currentY,
            button,
            buttons,
            clickCount: options?.clickCount ?? 1
          }).pipe(
            CdpErrors.mapCdpError,
            Effect.tap(() =>
              Effect.sync(() => {
                pressedButtons.add(button)
              })
            )
          )
        })
      )
    )

  const up = (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const button = options?.button ?? "left"
          const buttons = getButtonsMask() & ~buttonToButtonsBit(button)
          return cdp.send(Input.dispatchMouseEvent, {
            type: "mouseReleased",
            x: currentX,
            y: currentY,
            button,
            buttons,
            clickCount: options?.clickCount ?? 1
          }).pipe(
            CdpErrors.mapCdpError,
            Effect.tap(() =>
              Effect.sync(() => {
                pressedButtons.delete(button)
              })
            )
          )
        })
      )
    )

  const click = Effect.fnUntraced(function*(
    x: number,
    y: number,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const button = options?.button ?? "left"
    const clickCount = options?.clickCount ?? 1
    if (options?.delay === undefined) {
      yield* ensureOpen
      yield* sendEventsPipelined(
        buildPipelinedClickEvents(cdp, {
          x,
          y,
          button,
          clickCount,
          baseButtons: getButtonsMask(),
          onMove: () => {
            currentX = x
            currentY = y
          },
          onPress: () => {
            pressedButtons.add(button)
          },
          onRelease: () => {
            pressedButtons.delete(button)
          }
        })
      )
      return
    }
    yield* move(x, y)
    for (let i = 1; i <= clickCount; i++) {
      yield* InternalLifecycle.pressWithDelay({
        down: down({ button, clickCount: i }),
        up: up({ button, clickCount: i }),
        delay: options.delay
      })
    }
  })

  const wheel = (deltaX: number, deltaY: number): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          cdp.send(Input.dispatchMouseEvent, {
            type: "mouseWheel",
            x: currentX,
            y: currentY,
            deltaX,
            deltaY
          }).pipe(CdpErrors.mapCdpError)
        )
      )
    )

  return { move, click, down, up, wheel }
}
