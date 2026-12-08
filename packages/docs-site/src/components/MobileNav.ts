import * as Schema from "effect/Schema"
import * as Html from "effect/ui/html/Html"
import { Dialog, DialogDismissReason } from "effect/ui/kit/Dialog"
import * as UiSchema from "effect/ui/UiSchema"
import { docsData } from "virtual:docs"
import { AppRoute } from "../domain/Routes.ts"
import { CloseIcon } from "./Icons.ts"
import { renderSidebarNav } from "./Sidebar.ts"

const MobileNavMessage = UiSchema.TaggedEnum({
  RequestedClose: { reason: DialogDismissReason },
  ClickedLink: {}
})

export const MobileNavEvents = UiSchema.TaggedEnum({
  Closed: {}
})

export const MobileNav = Html.component({
  name: "MobileNav",
  props: Schema.Struct({
    open: Schema.Boolean,
    route: AppRoute
  }),
  model: Schema.Struct({}),
  message: MobileNavMessage,
  events: MobileNavEvents
}).make({
  init: () => ({}),
  update: {
    RequestedClose: ($) => $.emit(MobileNavEvents.Closed()),
    ClickedLink: ($) => $.emit(MobileNavEvents.Closed())
  },
  view: (h) =>
    Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => MobileNavMessage.RequestedClose({ reason }),
        Settled: () => undefined
      },
      view: (dialog) =>
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("dialog-backdrop")),
          dialog.viewport(h.div.class("drawer-viewport")).children(
            dialog.popup(h.div.class("drawer-popup")).children(
              h.div.class("drawer-header").children(
                dialog.title(h.h2.class("drawer-title")).children(docsData.packageName),
                dialog.close(
                  h.button
                    .class("icon-btn")
                    .attrs({ type: "button", "aria-label": "Close navigation" })
                ).children(CloseIcon(h, 16))
              ),
              h.div.class("drawer-body").children(
                renderSidebarNav(h, {
                  groups: docsData.groups,
                  route: h.props.route,
                  onNavigate: MobileNavMessage.ClickedLink()
                })
              )
            )
          )
        ) ?? h.text("")
    })
})
