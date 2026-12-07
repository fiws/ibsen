/**
 * Typed Chrome DevTools Protocol (CDP) command and event descriptors.
 *
 * Commands and events can be defined as zero-overhead phantom-typed handles via
 * {@link command} and {@link event}, or backed by Effect `Schema` codecs via
 * {@link commandSchema} and {@link eventSchema}. Both share the same
 * `CdpClient.send` and `CdpClient.events` calling surface.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as CdpError from "./CdpError.ts"

/**
 * Runtime type identifier for CDP command descriptors.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const CommandTypeId = "~kurogo/cdp/Cdp/Command" as const

/**
 * Runtime type identifier for CDP event descriptors.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const EventTypeId = "~kurogo/cdp/Cdp/Event" as const

/**
 * A typed CDP command descriptor pairing a protocol method name with its
 * parameter and result types, and optional runtime encoding or decoding hooks.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Command<out Method extends string, in Params = void, out Result = void> {
  readonly [CommandTypeId]: typeof CommandTypeId
  readonly method: Method
  readonly encodeParams?:
    | ((params: Params) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, CdpError.CdpError>)
    | undefined
  readonly decodeResult?:
    | ((result: unknown) => Effect.Effect<Result, CdpError.CdpError>)
    | undefined
}

/**
 * Type helpers for extracting parts of a {@link Command}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Command {
  /**
   * Any CDP command descriptor.
   *
   * @since 0.1.0
   */
  export type Any = Command<string, any, any>

  /**
   * Extracts the protocol method name of a command descriptor.
   *
   * @since 0.1.0
   */
  export type Method<C extends Any> = C extends Command<infer M, any, any> ? M : never

  /**
   * Extracts the parameter type of a command descriptor.
   *
   * @since 0.1.0
   */
  export type Params<C extends Any> = C extends Command<any, infer P, any> ? P : never

  /**
   * Extracts the result type of a command descriptor.
   *
   * @since 0.1.0
   */
  export type Result<C extends Any> = C extends Command<any, any, infer R> ? R : never
}

/**
 * A typed CDP event descriptor pairing a protocol event name with its payload
 * type and an optional runtime decoder.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Event<out Method extends string, out Params = void> {
  readonly [EventTypeId]: typeof EventTypeId
  readonly method: Method
  readonly decodeParams?:
    | ((params: unknown) => Effect.Effect<Params, CdpError.CdpError>)
    | undefined
}

/**
 * Type helpers for extracting parts of an {@link Event}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Event {
  /**
   * Any CDP event descriptor.
   *
   * @since 0.1.0
   */
  export type Any = Event<string, any>

  /**
   * Extracts the protocol method name of an event descriptor.
   *
   * @since 0.1.0
   */
  export type Method<E extends Any> = E extends Event<infer M, any> ? M : never

  /**
   * Extracts the payload type of an event descriptor.
   *
   * @since 0.1.0
   */
  export type Params<E extends Any> = E extends Event<any, infer P> ? P : never
}

/**
 * Returns whether a value is a CDP {@link Command} descriptor.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCommand = (u: unknown): u is Command.Any => Predicate.hasProperty(u, CommandTypeId)

/**
 * Returns whether a value is a CDP {@link Event} descriptor.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isEvent = (u: unknown): u is Event.Any => Predicate.hasProperty(u, EventTypeId)

/**
 * Creates a lightweight, zero-overhead CDP command descriptor.
 *
 * **Details**
 *
 * Pass a method name directly for commands with no parameters or result, or
 * supply `<Params, Result>()` first to preserve the literal method type.
 *
 * **Example** (Defining typed CDP commands)
 *
 * ```ts
 * import { Cdp } from "kurogo/cdp"
 *
 * const enable = Cdp.command("Page.enable")
 * const navigate = Cdp.command<
 *   { readonly url: string },
 *   { readonly frameId: string }
 * >()("Page.navigate")
 *
 * const methods = [enable.method, navigate.method]
 * methods // => ["Page.enable", "Page.navigate"]
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const command: {
  <Params = void, Result = void>(): <const Method extends string>(method: Method) => Command<Method, Params, Result>
  <const Method extends string>(method: Method): Command<Method, void, void>
} = ((method?: string) => {
  if (method !== undefined) {
    return { [CommandTypeId]: CommandTypeId, method }
  }
  return <const Method extends string>(name: Method): Command<Method, any, any> => ({
    [CommandTypeId]: CommandTypeId,
    method: name
  })
}) as typeof command

/**
 * Creates a lightweight, zero-overhead CDP event descriptor.
 *
 * **Example** (Defining a typed CDP event)
 *
 * ```ts
 * import { Cdp } from "kurogo/cdp"
 *
 * const loadEventFired = Cdp.event<{ readonly timestamp: number }>()("Page.loadEventFired")
 *
 * loadEventFired.method // => "Page.loadEventFired"
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const event: {
  <Params = void>(): <const Method extends string>(method: Method) => Event<Method, Params>
  <const Method extends string>(method: Method): Event<Method, void>
} = ((method?: string) => {
  if (method !== undefined) {
    return { [EventTypeId]: EventTypeId, method }
  }
  return <const Method extends string>(name: Method): Event<Method, any> => ({
    [EventTypeId]: EventTypeId,
    method: name
  })
}) as typeof event

const validationError = (description: string) => (cause: unknown): CdpError.CdpError =>
  new CdpError.CdpError({
    reason: new CdpError.ValidationError({ description, cause })
  })

const makeParamsEncoder = <Params extends Schema.Codec<any, any, never, never>>(
  method: string,
  schema: Params
): (params: Params["Type"]) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, CdpError.CdpError> => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema))
  return (params) =>
    encode(params === undefined ? {} : params).pipe(
      Effect.mapError(validationError(`Invalid CDP params for ${method}`)),
      Effect.flatMap((encoded) =>
        encoded === undefined || Predicate.isObject(encoded)
          ? Effect.succeed(encoded)
          : Effect.fail(
            new CdpError.CdpError({
              reason: new CdpError.ValidationError({
                description: `CDP command ${method} params must encode to a JSON object`
              })
            })
          )
      )
    )
}

const makeResultDecoder = <Result extends Schema.Codec<any, any, never, never>>(
  method: string,
  schema: Result
): (result: unknown) => Effect.Effect<Result["Type"], CdpError.CdpError> => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema))
  return (result) =>
    decode(result).pipe(
      Effect.mapError(validationError(`Invalid CDP result for ${method}`))
    )
}

/**
 * Creates a CDP command descriptor that validates parameters and/or results
 * using Effect `Schema` JSON codecs.
 *
 * **Details**
 *
 * Validation failures surface as a {@link CdpError.CdpError} with a
 * {@link CdpError.ValidationError} reason.
 *
 * **Example** (Defining a schema-validated command)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Cdp } from "kurogo/cdp"
 *
 * const navigate = Cdp.commandSchema("Page.navigate", {
 *   params: Schema.Struct({ url: Schema.String }),
 *   result: Schema.Struct({ frameId: Schema.String })
 * })
 *
 * navigate.method // => "Page.navigate"
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const commandSchema = <
  const Method extends string,
  Params extends Schema.Codec<any, any, never, never> | undefined = undefined,
  Result extends Schema.Codec<any, any, never, never> | undefined = undefined
>(
  method: Method,
  options: {
    readonly params?: Params | undefined
    readonly result?: Result | undefined
  }
): Command<
  Method,
  Params extends Schema.Codec<any, any, never, never> ? Params["Type"] : void,
  Result extends Schema.Codec<any, any, never, never> ? Result["Type"] : void
> => {
  return {
    [CommandTypeId]: CommandTypeId,
    method,
    encodeParams: options.params === undefined ? undefined : makeParamsEncoder(method, options.params),
    decodeResult: options.result === undefined ? undefined : makeResultDecoder(method, options.result)
  }
}

/**
 * Creates a CDP event descriptor that decodes event payloads using an Effect
 * `Schema` JSON codec.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const eventSchema = <
  const Method extends string,
  Params extends Schema.Codec<any, any, never, never>
>(
  method: Method,
  schema: Params
): Event<Method, Params["Type"]> => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema))
  return {
    [EventTypeId]: EventTypeId,
    method,
    decodeParams: (params) =>
      decode(params).pipe(
        Effect.mapError(validationError(`Invalid CDP event payload for ${method}`))
      )
  }
}

/**
 * Creates a lenient enum Schema for CDP output positions.
 *
 * **Details**
 *
 * Chromium rolls CDP daily and frequently adds new enum values. This schema is
 * typed as the known literal union while decoding any string at runtime so
 * newer browser versions do not break response or event decoding. Use
 * `Schema.Literals` for strict command inputs.
 *
 * **Example** (Decoding an unknown future enum value)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Cdp } from "kurogo/cdp"
 *
 * const ResourceType = Cdp.enumLiterals(["Document", "Script", "Fetch"])
 *
 * Schema.decodeUnknownSync(ResourceType)("Document") // => "Document"
 * Schema.decodeUnknownSync(ResourceType)("WebTransport") // => "WebTransport"
 * Schema.is(ResourceType)(42) // => false
 * ```
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const enumLiterals = <const Literals extends ReadonlyArray<string>>(
  literals: Literals
): Schema.refine<Literals[number], Schema.String> =>
  Schema.refine<Schema.String, Literals[number]>((_): _ is Literals[number] => true)(Schema.String).annotate({
    title: `enum(${literals.join(" | ")})`,
    description: `One of ${literals.map((l) => `"${l}"`).join(", ")}, or any string added by a newer browser`
  })

/**
 * Identifier of a CDP target (page, worker, browser, iframe, etc.).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TargetId = string

/**
 * Identifier of an attached flattened CDP session.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type SessionId = string

/**
 * Target metadata reported by the CDP `Target` domain.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface TargetInfo {
  readonly targetId: TargetId
  readonly type: string
  readonly title: string
  readonly url: string
  readonly attached: boolean
  readonly openerId?: TargetId | undefined
  readonly canAccessOpener?: boolean | undefined
  readonly openerFrameId?: string | undefined
  readonly parentFrameId?: string | undefined
  readonly browserContextId?: string | undefined
  readonly subtype?: string | undefined
}

/**
 * Built-in core `Target` domain descriptors used for session lifecycle and
 * target management.
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const Target = {
  /** Attaches to a target and returns its session identifier. */
  attachToTarget: /*#__PURE__*/ (/*#__PURE__*/ command<
    { readonly targetId: TargetId; readonly flatten?: boolean | undefined },
    { readonly sessionId: SessionId }
  >())("Target.attachToTarget"),

  /** Detaches from a previously attached target session. */
  detachFromTarget: /*#__PURE__*/ (/*#__PURE__*/ command<
    { readonly sessionId?: SessionId | undefined; readonly targetId?: TargetId | undefined },
    void
  >())("Target.detachFromTarget"),

  /** Retrieves a list of available targets. */
  getTargets: /*#__PURE__*/ (/*#__PURE__*/ command<
    {
      readonly filter?:
        | ReadonlyArray<{ readonly exclude?: boolean | undefined; readonly type?: string | undefined }>
        | undefined
    },
    { readonly targetInfos: ReadonlyArray<TargetInfo> }
  >())("Target.getTargets"),

  /** Creates a new page target. */
  createTarget: /*#__PURE__*/ (/*#__PURE__*/ command<
    {
      readonly url: string
      readonly left?: number | undefined
      readonly top?: number | undefined
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly browserContextId?: string | undefined
      readonly background?: boolean | undefined
      readonly newWindow?: boolean | undefined
    },
    { readonly targetId: TargetId }
  >())("Target.createTarget"),

  /** Closes a target. */
  closeTarget: /*#__PURE__*/ (/*#__PURE__*/ command<
    { readonly targetId: TargetId },
    { readonly success?: boolean | undefined }
  >())("Target.closeTarget"),

  /** Emitted when a target session is attached (for example via `setAutoAttach`). */
  attachedToTarget: /*#__PURE__*/ (/*#__PURE__*/ event<{
    readonly sessionId: SessionId
    readonly targetInfo: TargetInfo
    readonly waitingForDebugger: boolean
  }>())("Target.attachedToTarget"),

  /** Emitted when a target session is detached or its target terminates. */
  detachedFromTarget: /*#__PURE__*/ (/*#__PURE__*/ event<{
    readonly sessionId: SessionId
    readonly targetId?: TargetId | undefined
  }>())("Target.detachedFromTarget")
} as const
