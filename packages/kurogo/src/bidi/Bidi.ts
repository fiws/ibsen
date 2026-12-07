/**
 * Typed W3C WebDriver BiDi command and event descriptors.
 *
 * Commands and events can be defined as zero-overhead phantom-typed handles via
 * {@link command} and {@link event}, or backed by Effect `Schema` codecs via
 * {@link commandSchema} and {@link eventSchema}. Both share the same
 * `BidiClient.send` and `BidiClient.events` calling surface.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as BidiError from "./BidiError.ts"

/**
 * Runtime type identifier for WebDriver BiDi command descriptors.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const CommandTypeId = "~kurogo/bidi/Bidi/Command" as const

/**
 * Runtime type identifier for WebDriver BiDi event descriptors.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const EventTypeId = "~kurogo/bidi/Bidi/Event" as const

/**
 * A typed WebDriver BiDi command descriptor pairing a protocol method name with
 * its parameter and result types, and optional runtime encoding or decoding
 * hooks.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Command<out Method extends string, in Params = void, out Result = void> {
  readonly [CommandTypeId]: typeof CommandTypeId
  readonly method: Method
  readonly encodeParams?:
    | ((params: Params) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, BidiError.BidiError>)
    | undefined
  readonly decodeResult?:
    | ((result: unknown) => Effect.Effect<Result, BidiError.BidiError>)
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
   * Any WebDriver BiDi command descriptor.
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
 * A typed WebDriver BiDi event descriptor pairing a protocol event name with
 * its payload type and an optional runtime decoder.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Event<out Method extends string, out Params = void> {
  readonly [EventTypeId]: typeof EventTypeId
  readonly method: Method
  readonly decodeParams?:
    | ((params: unknown) => Effect.Effect<Params, BidiError.BidiError>)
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
   * Any WebDriver BiDi event descriptor.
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
 * Returns whether a value is a WebDriver BiDi {@link Command} descriptor.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCommand = (u: unknown): u is Command.Any => Predicate.hasProperty(u, CommandTypeId)

/**
 * Returns whether a value is a WebDriver BiDi {@link Event} descriptor.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isEvent = (u: unknown): u is Event.Any => Predicate.hasProperty(u, EventTypeId)

/**
 * Creates a lightweight, zero-overhead WebDriver BiDi command descriptor.
 *
 * **Details**
 *
 * Pass a method name directly for commands with no parameters or result, or
 * supply `<Params, Result>()` first to preserve the literal method type.
 *
 * **Example** (Defining zero-overhead WebDriver BiDi command descriptors)
 *
 * ```ts
 * import { Bidi } from "kurogo/bidi"
 *
 * const sessionStatus = Bidi.command<void, { readonly ready: boolean; readonly message: string }>()(
 *   "session.status"
 * )
 * const sessionEnd = Bidi.command("session.end")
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
 * Creates a lightweight, zero-overhead WebDriver BiDi event descriptor.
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

const validationError = (description: string) => (cause: unknown): BidiError.BidiError =>
  new BidiError.BidiError({
    reason: new BidiError.ValidationError({ description, cause })
  })

const makeParamsEncoder = <Params extends Schema.Codec<any, any, never, never>>(
  method: string,
  schema: Params
): (params: Params["Type"]) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, BidiError.BidiError> => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema))
  return (params) =>
    encode(params === undefined ? {} : params).pipe(
      Effect.mapError(validationError(`Invalid BiDi params for ${method}`)),
      Effect.flatMap((encoded) =>
        encoded === undefined || Predicate.isObject(encoded)
          ? Effect.succeed(encoded)
          : Effect.fail(
            new BidiError.BidiError({
              reason: new BidiError.ValidationError({
                description: `BiDi command ${method} params must encode to a JSON object`
              })
            })
          )
      )
    )
}

const makeResultDecoder = <Result extends Schema.Codec<any, any, never, never>>(
  method: string,
  schema: Result
): (result: unknown) => Effect.Effect<Result["Type"], BidiError.BidiError> => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema))
  return (result) =>
    decode(result).pipe(
      Effect.mapError(validationError(`Invalid BiDi result for ${method}`))
    )
}

/**
 * Creates a WebDriver BiDi command descriptor that validates parameters and/or
 * results using Effect `Schema` JSON codecs.
 *
 * **Details**
 *
 * Validation failures surface as a {@link BidiError.BidiError} with a
 * {@link BidiError.ValidationError} reason.
 *
 * **Example** (Defining a Schema-validated WebDriver BiDi command)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { Bidi } from "kurogo/bidi"
 *
 * const sessionStatus = Bidi.commandSchema("session.status", {
 *   result: Schema.Struct({
 *     ready: Schema.Boolean,
 *     message: Schema.String
 *   })
 * })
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
> => ({
  [CommandTypeId]: CommandTypeId,
  method,
  encodeParams: options.params === undefined ? undefined : makeParamsEncoder(method, options.params),
  decodeResult: options.result === undefined ? undefined : makeResultDecoder(method, options.result)
})

/**
 * Creates a WebDriver BiDi event descriptor that decodes event payloads using
 * an Effect `Schema` JSON codec.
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
        Effect.mapError(validationError(`Invalid BiDi event payload for ${method}`))
      )
  }
}

/**
 * Creates a lenient enum Schema for WebDriver BiDi output positions.
 *
 * **Details**
 *
 * Typed as the known literal union while decoding any string at runtime so
 * enum values added by newer browsers do not break response or event decoding.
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
 * Built-in core `session` module descriptors used for session lifecycle and
 * event subscription management.
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const Session = {
  /** Queries whether the remote end is ready to create a new session. */
  status: /*#__PURE__*/ (/*#__PURE__*/ command<
    void,
    {
      readonly ready: boolean
      readonly message: string
    }
  >())("session.status"),

  /** Creates a new WebDriver BiDi session with requested capabilities. */
  new: /*#__PURE__*/ (/*#__PURE__*/ command<
    {
      readonly capabilities: {
        readonly alwaysMatch?: Readonly<Record<string, unknown>> | undefined
        readonly firstMatch?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined
      }
    },
    {
      readonly sessionId: string
      readonly capabilities: Readonly<Record<string, unknown>>
    }
  >())("session.new"),

  /** Ends the current WebDriver BiDi session. */
  end: /*#__PURE__*/ command("session.end"),

  /** Subscribes the remote end to emit the named BiDi events. */
  subscribe: /*#__PURE__*/ (/*#__PURE__*/ command<
    {
      readonly events: ReadonlyArray<string>
      readonly contexts?: ReadonlyArray<string> | undefined
      readonly userContexts?: ReadonlyArray<string> | undefined
    },
    {
      readonly subscription: string
    }
  >())("session.subscribe"),

  /** Unsubscribes previously registered BiDi event subscriptions. */
  unsubscribe: /*#__PURE__*/ (/*#__PURE__*/ command<
    | { readonly subscriptions: ReadonlyArray<string> }
    | { readonly events: ReadonlyArray<string> },
    void
  >())("session.unsubscribe")
} as const
