import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Input from "../../bidi-protocol/Input.ts"
import type * as BidiClient from "../../bidi/BidiClient.ts"
import type * as BrowserError from "../../BrowserError.ts"
import type * as Locator from "../../Locator.ts"
import type * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalJs from "../js.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as BidiErrors from "./errors.ts"

/**
 * W3C WebDriver Private Use Area code points for non-printable keys.
 * See https://w3c.github.io/webdriver/#keyboard-actions
 */
const WEBDRIVER_KEYS: Readonly<Record<string, string>> = {
  Cancel: "\uE001",
  Help: "\uE002",
  Backspace: "\uE003",
  Tab: "\uE004",
  Clear: "\uE005",
  Return: "\uE006",
  Enter: "\uE006",
  Shift: "\uE008",
  ShiftLeft: "\uE008",
  ShiftRight: "\uE050",
  Control: "\uE009",
  ControlLeft: "\uE009",
  ControlRight: "\uE051",
  Alt: "\uE00A",
  AltLeft: "\uE00A",
  AltRight: "\uE052",
  Pause: "\uE00B",
  Escape: "\uE00C",
  Space: " ",
  " ": " ",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  End: "\uE010",
  Home: "\uE011",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Insert: "\uE016",
  Delete: "\uE017",
  F1: "\uE031",
  F2: "\uE032",
  F3: "\uE033",
  F4: "\uE034",
  F5: "\uE035",
  F6: "\uE036",
  F7: "\uE037",
  F8: "\uE038",
  F9: "\uE039",
  F10: "\uE03A",
  F11: "\uE03B",
  F12: "\uE03C",
  Meta: "\uE03D",
  MetaLeft: "\uE03D",
  MetaRight: "\uE053",
  Numpad0: "\uE01A",
  Numpad1: "\uE01B",
  Numpad2: "\uE01C",
  Numpad3: "\uE01D",
  Numpad4: "\uE01E",
  Numpad5: "\uE01F",
  Numpad6: "\uE020",
  Numpad7: "\uE021",
  Numpad8: "\uE022",
  Numpad9: "\uE023",
  NumpadMultiply: "\uE024",
  NumpadAdd: "\uE025",
  NumpadSubtract: "\uE027",
  NumpadDecimal: "\uE028",
  NumpadDivide: "\uE029",
  NumpadEnter: "\uE007",
  Semicolon: ";",
  Equal: "=",
  Comma: ",",
  Minus: "-",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  BracketLeft: "[",
  Backslash: "\\",
  BracketRight: "]",
  Quote: "'"
}

const resolveKeyValue = (key: string): string => {
  if (key === "ControlOrMeta") {
    return InternalJs.isDarwin() ? "\uE03D" : "\uE009"
  }
  if (Object.hasOwn(WEBDRIVER_KEYS, key)) {
    return WEBDRIVER_KEYS[key]
  }
  const keyCodeMatch = /^Key([A-Z])$/.exec(key)
  if (keyCodeMatch !== null) {
    return keyCodeMatch[1].toLowerCase()
  }
  const digitCodeMatch = /^Digit([0-9])$/.exec(key)
  if (digitCodeMatch !== null) {
    return digitCodeMatch[1]
  }
  return key
}

const resolveModifierValue = (mod: Locator.Modifier): string => {
  switch (mod) {
    case "Alt":
      return "\uE00A"
    case "Control":
      return "\uE009"
    case "ControlOrMeta":
      return InternalJs.isDarwin() ? "\uE03D" : "\uE009"
    case "Meta":
      return "\uE03D"
    case "Shift":
      return "\uE008"
  }
}

const buttonToCode = (button: Locator.MouseButton | undefined): number => {
  switch (button ?? "left") {
    case "left":
      return 0
    case "middle":
      return 1
    case "right":
      return 2
  }
}

const MOUSE_ID = "kurogo-mouse"
const KEYBOARD_ID = "kurogo-keyboard"
const WHEEL_ID = "kurogo-wheel"

const perform = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext,
  actions: ReadonlyArray<Input.SourceActions>
): Effect.Effect<void, BrowserError.BrowserError> =>
  bidi.send(Input.performActions, { context, actions }).pipe(BidiErrors.mapBidiError)

const withModifiers = <A>(
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext,
  modifiers: ReadonlyArray<Locator.Modifier> | undefined,
  body: Effect.Effect<A, BrowserError.BrowserError>
): Effect.Effect<A, BrowserError.BrowserError> => {
  if (modifiers === undefined || modifiers.length === 0) return body
  const keys = modifiers.map(resolveModifierValue)
  return Effect.acquireUseRelease(
    perform(bidi, context, [{
      type: "key",
      id: KEYBOARD_ID,
      actions: keys.map((value) => ({ type: "keyDown", value }))
    }]),
    () => body,
    () =>
      perform(bidi, context, [{
        type: "key",
        id: KEYBOARD_ID,
        actions: keys.slice().reverse().map((value) => ({ type: "keyUp", value }))
      }]).pipe(Effect.ignore)
  )
}

/** @internal */
export const dispatchClickAt = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext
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
    const button = buttonToCode(options?.button)
    const clickCount = options?.clickCount ?? 1
    const moveAction: Input.PointerSourceAction = {
      type: "pointerMove",
      x: Math.round(point.x),
      y: Math.round(point.y),
      origin: "viewport"
    }

    if (options?.delay === undefined) {
      const pointerActions: Array<Input.PointerSourceAction> = [moveAction]
      for (let i = 0; i < clickCount; i++) {
        pointerActions.push({ type: "pointerDown", button })
        pointerActions.push({ type: "pointerUp", button })
      }
      yield* withModifiers(
        bidi,
        context,
        options?.modifiers,
        perform(bidi, context, [{
          type: "pointer",
          id: MOUSE_ID,
          parameters: { pointerType: "mouse" },
          actions: pointerActions
        }])
      )
      return
    }

    const delay = options.delay
    const pointerAction = (action: Input.PointerSourceAction) =>
      perform(bidi, context, [{
        type: "pointer",
        id: MOUSE_ID,
        parameters: { pointerType: "mouse" },
        actions: [action]
      }])

    yield* withModifiers(
      bidi,
      context,
      options?.modifiers,
      Effect.gen(function*() {
        yield* pointerAction(moveAction)
        for (let i = 0; i < clickCount; i++) {
          yield* InternalLifecycle.pressWithDelay({
            down: pointerAction({ type: "pointerDown", button }),
            up: pointerAction({ type: "pointerUp", button }),
            delay
          })
        }
      })
    )
  })

/** @internal */
export const dispatchHoverAt = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext
) =>
(
  point: Locator.Point,
  options?: {
    readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
  }
): Effect.Effect<void, BrowserError.BrowserError> =>
  withModifiers(
    bidi,
    context,
    options?.modifiers,
    perform(bidi, context, [{
      type: "pointer",
      id: MOUSE_ID,
      parameters: { pointerType: "mouse" },
      actions: [{
        type: "pointerMove",
        x: Math.round(point.x),
        y: Math.round(point.y),
        origin: "viewport"
      }]
    }])
  )

/** @internal */
export const makeKeyboard = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext,
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.void
): InternalDrivers.KeyboardDriver => {
  const down = (key: string): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        perform(bidi, context, [{
          type: "key",
          id: KEYBOARD_ID,
          actions: [{ type: "keyDown", value: resolveKeyValue(key) }]
        }])
      )
    )

  const up = (key: string): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        perform(bidi, context, [{
          type: "key",
          id: KEYBOARD_ID,
          actions: [{ type: "keyUp", value: resolveKeyValue(key) }]
        }])
      )
    )

  const press = (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => {
    if (options?.delay === undefined) {
      return ensureOpen.pipe(
        Effect.andThen(
          perform(bidi, context, [{
            type: "key",
            id: KEYBOARD_ID,
            actions: [
              { type: "keyDown", value: resolveKeyValue(key) },
              { type: "keyUp", value: resolveKeyValue(key) }
            ]
          }])
        )
      )
    }
    return InternalLifecycle.pressWithDelay({
      down: down(key),
      up: up(key),
      delay: options.delay
    })
  }

  const type = Effect.fnUntraced(function*(
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* ensureOpen
    const raw = InternalEncoding.revealSecret(text)
    if (raw.length === 0) return
    if (options?.delay !== undefined) {
      for (const ch of raw) {
        yield* press(ch, options)
      }
      return
    }
    const actions: Array<Input.KeySourceAction> = []
    for (const ch of raw) {
      actions.push({ type: "keyDown", value: ch })
      actions.push({ type: "keyUp", value: ch })
    }
    yield* perform(bidi, context, [{ type: "key", id: KEYBOARD_ID, actions }])
  })

  const insertText = (text: string | Redacted.Redacted<string>): Effect.Effect<void, BrowserError.BrowserError> =>
    type(text)

  return { press, type, insertText, down, up }
}

/** @internal */
export const makeMouse = (
  bidi: BidiClient.BidiClient,
  context: BrowsingContext.BrowsingContext,
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.void
): InternalDrivers.MouseDriver => {
  let currentX = 0
  let currentY = 0

  const move = Effect.fnUntraced(function*(
    x: number,
    y: number,
    options?: { readonly steps?: number | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* ensureOpen
    const steps = Math.max(1, options?.steps ?? 1)
    const startX = currentX
    const startY = currentY
    let finalX = startX
    let finalY = startY
    const actions: Array<Input.PointerSourceAction> = []
    for (let i = 1; i <= steps; i++) {
      finalX = Math.round(startX + ((x - startX) * i) / steps)
      finalY = Math.round(startY + ((y - startY) * i) / steps)
      actions.push({ type: "pointerMove", x: finalX, y: finalY, origin: "viewport" })
    }
    yield* perform(bidi, context, [{
      type: "pointer",
      id: MOUSE_ID,
      parameters: { pointerType: "mouse" },
      actions
    }])
    currentX = finalX
    currentY = finalY
  })

  const down = (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        perform(bidi, context, [{
          type: "pointer",
          id: MOUSE_ID,
          parameters: { pointerType: "mouse" },
          actions: [{ type: "pointerDown", button: buttonToCode(options?.button) }]
        }])
      )
    )

  const up = (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        perform(bidi, context, [{
          type: "pointer",
          id: MOUSE_ID,
          parameters: { pointerType: "mouse" },
          actions: [{ type: "pointerUp", button: buttonToCode(options?.button) }]
        }])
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
    yield* ensureOpen
    const nextX = Math.round(x)
    const nextY = Math.round(y)
    yield* dispatchClickAt(bidi, context)({ x: nextX, y: nextY }, options)
    currentX = nextX
    currentY = nextY
  })

  const wheel = (deltaX: number, deltaY: number): Effect.Effect<void, BrowserError.BrowserError> =>
    ensureOpen.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          perform(bidi, context, [{
            type: "wheel",
            id: WHEEL_ID,
            actions: [{
              type: "scroll",
              x: Math.round(currentX),
              y: Math.round(currentY),
              deltaX: Math.round(deltaX),
              deltaY: Math.round(deltaY),
              origin: "viewport"
            }]
          }])
        )
      )
    )

  return { move, click, down, up, wheel }
}
