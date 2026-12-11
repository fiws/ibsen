import type * as Html from "effect/ui/html/Html"

const svgAttrs = (size = 16) =>
  ({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.75",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true"
  }) as const

export const SearchIcon = <M>(h: Html.H<M>, size = 15) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "11", cy: "11", r: "7" }),
    h.path.attr("d", "m20 20-3.5-3.5")
  )

export const SunIcon = <M>(h: Html.H<M>, size = 16) =>
  h.svg.class("icon icon-sun").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "4" }),
    h.path.attr(
      "d",
      "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
    )
  )

export const MoonIcon = <M>(h: Html.H<M>, size = 16) =>
  h.svg.class("icon icon-moon").attrs(svgAttrs(size)).children(
    h.path.attr(
      "d",
      "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"
    )
  )

export const CopyIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.rect.attrs({ width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }),
    h.path.attr("d", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2")
  )

export const CheckIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M20 6 9 17l-5-5")
  )

export const MenuIcon = <M>(h: Html.H<M>, size = 18) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M4 6h16M4 12h16M4 18h16")
  )

export const CloseIcon = <M>(h: Html.H<M>, size = 16) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M18 6 6 18M6 6l12 12")
  )

export const GitHubIcon = <M>(h: Html.H<M>, size = 17) =>
  h.svg.class("icon").attrs({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "currentColor",
    "aria-hidden": "true"
  }).children(
    h.path.attr(
      "d",
      "M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"
    )
  )

export const ArrowUpRightIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M7 17 17 7M7 7h10v10")
  )

export const ChevronLeftIcon = <M>(h: Html.H<M>, size = 15) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m15 18-6-6 6-6")
  )

export const ChevronRightIcon = <M>(h: Html.H<M>, size = 15) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m9 18 6-6-6-6")
  )

export const BrandMark = <M>(h: Html.H<M>) =>
  h.svg.class("brand-mark").attrs({
    width: "18",
    height: "18",
    viewBox: "0 0 20 20",
    fill: "none",
    "aria-hidden": "true"
  }).children(
    h.rect.attrs({
      x: "2",
      y: "2",
      width: "16",
      height: "16",
      rx: "3.5",
      stroke: "currentColor",
      "stroke-width": "1.6"
    }),
    h.path.attrs({
      d: "M7 6.5v7M13 6.5 8.5 10l4.5 3.5",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    })
  )

export const PlayIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "currentColor",
    "aria-hidden": "true"
  }).children(
    h.path.attr(
      "d",
      "M6 4.75a1.25 1.25 0 0 1 1.9-.107l11.5 7.25a1.25 1.25 0 0 1 0 2.114l-11.5 7.25A1.25 1.25 0 0 1 6 20.25V4.75Z"
    )
  )

export const StepIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M6 5v14l9-7-9-7Z"),
    h.path.attr("d", "M18 5v14")
  )

export const StopIcon = <M>(h: Html.H<M>, size = 12) =>
  h.svg.class("icon").attrs({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "currentColor",
    "aria-hidden": "true"
  }).children(
    h.rect.attrs({ x: "5", y: "5", width: "14", height: "14", rx: "2.5" })
  )

export const ResetIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M3 12a9 9 0 1 0 3-6.7L3 8"),
    h.path.attr("d", "M3 3v5h5")
  )

export const BoltIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M13 2 4 14h7l-1 8 9-12h-7l1-8Z")
  )
