import { Context, Effect, Schema, SchemaTransformation } from "effect"

export class ApiToken extends Context.Service<ApiToken, string>()("typetest/ApiToken") {}
export class OtherService extends Context.Service<OtherService, number>()("typetest/OtherService") {}
export class DecoderDep extends Context.Service<DecoderDep, string>()("typetest/DecoderDep") {}
export class EncoderDep extends Context.Service<EncoderDep, string>()("typetest/EncoderDep") {}
export class DialogDep extends Context.Service<DialogDep, string>()("typetest/DialogDep") {}
export class CheckDep extends Context.Service<CheckDep, boolean>()("typetest/CheckDep") {}

const ContextualDecodeString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.map(DecoderDep, (p) => `${p}:${s}`),
      encode: (s) => Effect.succeed(s)
    })
  )
)

const ContextualEncodeString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.succeed(s),
      encode: (s) => Effect.map(EncoderDep, (p) => `${s}:${p}`)
    })
  )
)

export const ContextualBody = Schema.Struct({
  code: ContextualDecodeString
})

export const ContextualResponse = Schema.Struct({
  tag: ContextualEncodeString
})
