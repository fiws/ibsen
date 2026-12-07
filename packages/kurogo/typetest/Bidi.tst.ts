import type { Effect, Schema, Scope, Stream } from "effect"
import { Bidi, type BidiClient, type BidiError } from "kurogo/bidi"
import { describe, expect, it } from "tstyche"

describe("kurogo/bidi types", () => {
  it("preserves method, params, and result types for commands and events", () => {
    const status = Bidi.Session.status
    const navigate = Bidi.command<
      { readonly context: string; readonly url: string },
      { readonly navigation: string | null; readonly url: string }
    >()("browsingContext.navigate")
    const optionalCmd = Bidi.command<
      { readonly maxDepth?: number | undefined },
      { readonly contexts: Array<string> }
    >()(
      "browsingContext.getTree"
    )
    const loadEvent = Bidi.event<{ readonly context: string; readonly url: string }>()("browsingContext.load")

    expect<Bidi.Command.Method<typeof navigate>>().type.toBe<"browsingContext.navigate">()
    expect<Bidi.Command.Params<typeof navigate>>().type.toBe<{ readonly context: string; readonly url: string }>()
    expect<Bidi.Command.Result<typeof navigate>>().type.toBe<
      { readonly navigation: string | null; readonly url: string }
    >()
    expect<Bidi.Event.Method<typeof loadEvent>>().type.toBe<"browsingContext.load">()

    const useClient = (client: BidiClient.BidiClient) => {
      expect(client.send(status)).type.toBe<
        Effect.Effect<{ readonly ready: boolean; readonly message: string }, BidiError.BidiError>
      >()
      expect(client.send(optionalCmd)).type.toBe<
        Effect.Effect<{ readonly contexts: Array<string> }, BidiError.BidiError>
      >()
      expect(client.send(navigate, { context: "c1", url: "https://example.com" })).type.toBe<
        Effect.Effect<{ readonly navigation: string | null; readonly url: string }, BidiError.BidiError>
      >()
      expect(client.send).type.not.toBeCallableWith(navigate)
      expect(client.events(loadEvent)).type.toBe<
        Stream.Stream<{ readonly context: string; readonly url: string }, BidiError.BidiError>
      >()
      expect(client.subscribe(loadEvent)).type.toBe<
        Effect.Effect<
          Stream.Stream<{ readonly context: string; readonly url: string }, BidiError.BidiError>,
          BidiError.BidiError,
          Scope.Scope
        >
      >()
    }
    void useClient

    const lit = Bidi.enumLiterals(["viewport", "document"])
    expect<Schema.Schema.Type<typeof lit>>().type.toBe<"viewport" | "document">()
  })
})
