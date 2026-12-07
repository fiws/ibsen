import type { Effect, Scope, Stream } from "effect"
import { Schema } from "effect"
import { Cdp } from "kurogo/cdp"
import type { CdpClient, CdpError } from "kurogo/cdp"
import { describe, expect, it } from "tstyche"

describe("Cdp", () => {
  it("preserves literal method names and parameter/result types on Cdp.command", () => {
    const enable = Cdp.command("Page.enable")
    expect(enable).type.toBe<Cdp.Command<"Page.enable", void, void>>()

    const navigate = Cdp.command<
      { readonly url: string },
      { readonly frameId: string }
    >()("Page.navigate")
    expect(navigate).type.toBe<
      Cdp.Command<"Page.navigate", { readonly url: string }, { readonly frameId: string }>
    >()
    expect<Cdp.Command.Method<typeof navigate>>().type.toBe<"Page.navigate">()
    expect<Cdp.Command.Params<typeof navigate>>().type.toBe<{ readonly url: string }>()
    expect<Cdp.Command.Result<typeof navigate>>().type.toBe<{ readonly frameId: string }>()
  })

  it("infers commandSchema and eventSchema types", () => {
    const cmd = Cdp.commandSchema("Page.navigate", {
      params: Schema.Struct({ url: Schema.String }),
      result: Schema.Struct({ frameId: Schema.String })
    })
    expect(cmd).type.toBe<
      Cdp.Command<"Page.navigate", { readonly url: string }, { readonly frameId: string }>
    >()

    const evt = Cdp.eventSchema("Page.loadEventFired", Schema.Struct({ timestamp: Schema.Number }))
    expect(evt).type.toBe<Cdp.Event<"Page.loadEventFired", { readonly timestamp: number }>>()
  })

  it("enumLiterals produces a refined String typed as the declared literals", () => {
    expect(Cdp.enumLiterals(["Document", "Script"])).type.toBe<
      Schema.refine<"Document" | "Script", Schema.String>
    >()
  })

  it("enforces required params and allows omitting void or all-optional params on send", () => {
    const enable = Cdp.command("Page.enable")
    const reload = Cdp.command<{ readonly ignoreCache?: boolean | undefined }, void>()("Page.reload")
    const navigate = Cdp.command<
      { readonly url: string },
      { readonly frameId: string }
    >()("Page.navigate")
    const loaded = Cdp.event<{ readonly timestamp: number }>()("Page.loadEventFired")

    const testClient = (client: CdpClient.CdpClient, session: CdpClient.CdpSession) => {
      expect(client).type.toBeAssignableTo<CdpClient.CdpEndpoint>()
      expect(session).type.toBeAssignableTo<CdpClient.CdpEndpoint>()

      expect(client.send(enable)).type.toBe<Effect.Effect<void, CdpError.CdpError>>()
      expect(client.send(reload)).type.toBe<Effect.Effect<void, CdpError.CdpError>>()
      expect(client.send(reload, { ignoreCache: true })).type.toBe<Effect.Effect<void, CdpError.CdpError>>()
      expect(client.send(navigate, { url: "https://example.com" })).type.toBe<
        Effect.Effect<{ readonly frameId: string }, CdpError.CdpError>
      >()
      expect(client.send).type.not.toBeCallableWith(navigate)

      expect(session.events(loaded)).type.toBe<Stream.Stream<{ readonly timestamp: number }, CdpError.CdpError>>()
      expect(session.subscribe(loaded)).type.toBe<
        Effect.Effect<Stream.Stream<{ readonly timestamp: number }, CdpError.CdpError>, CdpError.CdpError, Scope.Scope>
      >()
    }
    void testClient
  })
})
