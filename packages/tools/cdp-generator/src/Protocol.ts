/**
 * Schema and TypeScript models for Chrome DevTools Protocol JSON
 * specifications (`browser_protocol.json`, `js_protocol.json`, and live
 * `/json/protocol` responses).
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/**
 * Protocol version header (`{ major, minor }`).
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolVersion = Schema.Struct({
  major: Schema.String,
  minor: Schema.String
})

/**
 * Decoded type of {@link ProtocolVersion}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolVersion = typeof ProtocolVersion.Type

/**
 * Element type descriptor for array-typed protocol fields and types.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolItems = Schema.Struct({
  type: Schema.optional(Schema.String),
  $ref: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.String))
})

/**
 * Decoded type of {@link ProtocolItems}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolItems = typeof ProtocolItems.Type

/**
 * Property, parameter, or return field inside a CDP type, command, or event.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolProperty = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  optional: Schema.optional(Schema.Boolean),
  experimental: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.String),
  $ref: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.String)),
  items: Schema.optional(ProtocolItems)
})

/**
 * Decoded type of {@link ProtocolProperty}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolProperty = typeof ProtocolProperty.Type

/**
 * Named type declaration inside a CDP domain.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolType = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  description: Schema.optional(Schema.String),
  experimental: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  enum: Schema.optional(Schema.Array(Schema.String)),
  properties: Schema.optional(Schema.Array(ProtocolProperty)),
  items: Schema.optional(ProtocolItems)
})

/**
 * Decoded type of {@link ProtocolType}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolType = typeof ProtocolType.Type

/**
 * Command declaration inside a CDP domain.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolCommand = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  experimental: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  redirect: Schema.optional(Schema.String),
  parameters: Schema.optional(Schema.Array(ProtocolProperty)),
  returns: Schema.optional(Schema.Array(ProtocolProperty))
})

/**
 * Decoded type of {@link ProtocolCommand}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolCommand = typeof ProtocolCommand.Type

/**
 * Event declaration inside a CDP domain.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolEvent = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  experimental: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  parameters: Schema.optional(Schema.Array(ProtocolProperty))
})

/**
 * Decoded type of {@link ProtocolEvent}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolEvent = typeof ProtocolEvent.Type

/**
 * Domain declaration containing types, commands, and events.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolDomain = Schema.Struct({
  domain: Schema.String,
  description: Schema.optional(Schema.String),
  experimental: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  dependencies: Schema.optional(Schema.Array(Schema.String)),
  types: Schema.optional(Schema.Array(ProtocolType)),
  commands: Schema.optional(Schema.Array(ProtocolCommand)),
  events: Schema.optional(Schema.Array(ProtocolEvent))
})

/**
 * Decoded type of {@link ProtocolDomain}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolDomain = typeof ProtocolDomain.Type

/**
 * Top-level Chrome DevTools Protocol JSON specification.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ProtocolSpec = Schema.Struct({
  version: Schema.optional(ProtocolVersion),
  domains: Schema.Array(ProtocolDomain)
})

/**
 * Decoded type of {@link ProtocolSpec}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProtocolSpec = typeof ProtocolSpec.Type

const decodeSpec = Schema.decodeUnknownResult(ProtocolSpec)

/**
 * Decodes an unknown JSON value into a validated {@link ProtocolSpec}.
 *
 * @stability experimental
 * @category decoding
 * @since 0.1.0
 */
export const decodeProtocolSpec = (input: unknown): Result.Result<ProtocolSpec, Schema.SchemaError> => decodeSpec(input)
