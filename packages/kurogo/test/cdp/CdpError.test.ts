import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { CdpError } from "kurogo/cdp"

describe("CdpError", () => {
  it.effect("round-trips every CdpError reason through JSON encoding and decoding", () =>
    Effect.gen(function*() {
      const reasons: ReadonlyArray<CdpError.CdpErrorReason> = [
        new CdpError.TransportError({ description: "socket dropped", closeCode: 1006 }),
        new CdpError.ProtocolError({
          method: "Page.navigate",
          sessionId: "S1",
          code: -32602,
          data: { field: "url" },
          description: "Invalid parameters"
        }),
        new CdpError.HttpError({ status: 404, url: "http://127.0.0.1:9222/json/close/x", description: "Not found" }),
        new CdpError.ClosedError({ sessionId: "S1", description: "CDP session S1 detached" }),
        new CdpError.TimeoutError({ method: "Page.navigate", sessionId: "S1" }),
        new CdpError.ValidationError({ description: "Invalid CDP params for Page.navigate" })
      ]

      const encode = Schema.encodeEffect(Schema.toCodecJson(CdpError.CdpError))
      const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(CdpError.CdpError))

      for (const reason of reasons) {
        const error = new CdpError.CdpError({ reason })
        assert.isTrue(CdpError.isCdpError(error))
        assert.isTrue(CdpError.isCdpErrorReason(error.reason))
        assert.strictEqual(error.message, reason.message)
        assert.strictEqual(error.cause, reason)

        const encoded = yield* encode(error)
        const decoded = yield* decode(JSON.parse(JSON.stringify(encoded)))
        assert.instanceOf(decoded, CdpError.CdpError)
        assert.strictEqual(decoded.reason._tag, reason._tag)
        assert.strictEqual(decoded.message, error.message)
      }
    }))

  it("formats descriptive messages for each reason variant", () => {
    assert.strictEqual(
      new CdpError.TransportError({ description: "closed", closeCode: 1006 }).message,
      "closed (close code 1006)"
    )
    assert.strictEqual(
      new CdpError.ProtocolError({ method: "Page.navigate", code: -32602, description: "Invalid parameters" }).message,
      "Page.navigate: Invalid parameters (code -32602)"
    )
    assert.strictEqual(
      new CdpError.HttpError({ status: 404, url: "http://127.0.0.1:9222/json/list", description: "Missing" }).message,
      "CDP HTTP status 404 (http://127.0.0.1:9222/json/list): Missing"
    )
    assert.strictEqual(new CdpError.ClosedError({ sessionId: "S1" }).message, "CDP session S1 detached")
    assert.strictEqual(new CdpError.ClosedError({}).message, "CDP connection closed")
    assert.strictEqual(
      new CdpError.TimeoutError({ method: "Page.navigate", sessionId: "S1" }).message,
      "CDP command Page.navigate on session S1 timed out"
    )
  })
})
