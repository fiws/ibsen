import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Hash from "effect/Hash"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import * as BrowserError from "../BrowserError.ts"
import type * as Locator from "../Locator.ts"
import * as InternalEncoding from "./encoding.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalFiles from "./files.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export const LocatorTypeId = "~ibsen/Locator" as const

const SpecSymbol = Symbol.for("ibsen/Locator/spec")
const InvalidReasonSymbol = Symbol.for("ibsen/Locator/invalidReason")
const DescriptionSymbol = Symbol.for("ibsen/Locator/description")

interface SerializedTextMatcher {
  readonly kind: "string" | "regex"
  readonly value: string
  readonly flags?: string | undefined
  readonly exact?: boolean | undefined
}

type SerializedRoleOptions = {
  readonly name?: SerializedTextMatcher | undefined
  readonly checked?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly expanded?: boolean | undefined
  readonly pressed?: boolean | undefined
  readonly selected?: boolean | undefined
  readonly level?: number | undefined
  readonly includeHidden?: boolean | undefined
}

type LocatorSpec =
  | { readonly _tag: "Css"; readonly selector: string }
  | { readonly _tag: "Role"; readonly role: string; readonly options?: SerializedRoleOptions | undefined }
  | { readonly _tag: "Text"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Label"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Placeholder"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "TestId"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Chain"; readonly parent: LocatorSpec; readonly child: LocatorSpec }
  | {
    readonly _tag: "Filter"
    readonly base: LocatorSpec
    readonly has?: LocatorSpec | undefined
    readonly hasNot?: LocatorSpec | undefined
    readonly hasText?: SerializedTextMatcher | undefined
    readonly hasNotText?: SerializedTextMatcher | undefined
  }
  | { readonly _tag: "And"; readonly left: LocatorSpec; readonly right: LocatorSpec }
  | { readonly _tag: "Or"; readonly left: LocatorSpec; readonly right: LocatorSpec }
  | { readonly _tag: "Nth"; readonly base: LocatorSpec; readonly index: number }
  | { readonly _tag: "InFrame"; readonly frameChain: ReadonlyArray<LocatorSpec>; readonly inner: LocatorSpec }

const serializeTextMatcher = (
  input: string | RegExp,
  exact?: boolean | undefined
): SerializedTextMatcher =>
  input instanceof RegExp
    ? { kind: "regex", value: input.source, flags: input.flags }
    : { kind: "string", value: input, exact }

interface RoleInputOptions {
  readonly name?: string | RegExp | undefined
  readonly exact?: boolean | undefined
  readonly checked?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly expanded?: boolean | undefined
  readonly pressed?: boolean | undefined
  readonly selected?: boolean | undefined
  readonly level?: number | undefined
  readonly includeHidden?: boolean | undefined
}

const serializeRoleOptions = (
  options?: RoleInputOptions | undefined
): SerializedRoleOptions | undefined => {
  if (options === undefined) return undefined
  return {
    name: options.name !== undefined ? serializeTextMatcher(options.name, options.exact) : undefined,
    checked: options.checked,
    disabled: options.disabled,
    expanded: options.expanded,
    pressed: options.pressed,
    selected: options.selected,
    level: options.level,
    includeHidden: options.includeHidden
  }
}

const formatTextMatcher = (m: SerializedTextMatcher): string =>
  m.kind === "regex" ? `/${m.value}/${m.flags ?? ""}` : JSON.stringify(m.value)

const formatLocatorSpec = (spec: LocatorSpec): string => {
  switch (spec._tag) {
    case "Css":
      return spec.selector
    case "Role": {
      const name = spec.options?.name !== undefined ? `[name=${formatTextMatcher(spec.options.name)}]` : ""
      return `role=${spec.role}${name}`
    }
    case "Text":
      return `text=${formatTextMatcher(spec.matcher)}`
    case "Label":
      return `label=${formatTextMatcher(spec.matcher)}`
    case "Placeholder":
      return `placeholder=${formatTextMatcher(spec.matcher)}`
    case "TestId":
      return `testid=${formatTextMatcher(spec.matcher)}`
    case "Chain":
      return `${formatLocatorSpec(spec.parent)} >> ${formatLocatorSpec(spec.child)}`
    case "Filter": {
      const parts: Array<string> = []
      if (spec.has !== undefined) parts.push(`has=${formatLocatorSpec(spec.has)}`)
      if (spec.hasNot !== undefined) parts.push(`hasNot=${formatLocatorSpec(spec.hasNot)}`)
      if (spec.hasText !== undefined) parts.push(`hasText=${formatTextMatcher(spec.hasText)}`)
      if (spec.hasNotText !== undefined) parts.push(`hasNotText=${formatTextMatcher(spec.hasNotText)}`)
      return `${formatLocatorSpec(spec.base)} >> filter(${parts.join(", ")})`
    }
    case "And":
      return `${formatLocatorSpec(spec.left)} && ${formatLocatorSpec(spec.right)}`
    case "Or":
      return `${formatLocatorSpec(spec.left)} || ${formatLocatorSpec(spec.right)}`
    case "Nth":
      return `${formatLocatorSpec(spec.base)} >> nth=${spec.index}`
    case "InFrame":
      return `${spec.frameChain.map(formatLocatorSpec).join(" >> frame >> ")} >> ${formatLocatorSpec(spec.inner)}`
  }
}

interface InternalLocatorShape {
  readonly [SpecSymbol]: LocatorSpec
  readonly [InvalidReasonSymbol]: string | undefined
  readonly [DescriptionSymbol]: string | undefined
}

const getSpec = (locator: Locator.Locator): LocatorSpec => (locator as unknown as InternalLocatorShape)[SpecSymbol]

const getInvalidReason = (locator: Locator.Locator): string | undefined =>
  (locator as unknown as InternalLocatorShape)[InvalidReasonSymbol]

/** @internal */
export const getDescription = (locator: Locator.Locator): string | undefined =>
  (locator as unknown as InternalLocatorShape)[DescriptionSymbol]

const wrapSpec = (frameChain: ReadonlyArray<LocatorSpec>, spec: LocatorSpec): LocatorSpec =>
  frameChain.length === 0 ? spec : { _tag: "InFrame", frameChain, inner: spec }

const splitFrameChain = (
  spec: LocatorSpec
): { readonly frameChain: ReadonlyArray<LocatorSpec>; readonly inner: LocatorSpec } =>
  spec._tag === "InFrame"
    ? { frameChain: spec.frameChain, inner: spec.inner }
    : { frameChain: [], inner: spec }

const textMatcherEqual = (
  a: SerializedTextMatcher | undefined,
  b: SerializedTextMatcher | undefined
): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.kind === b.kind && a.value === b.value && a.flags === b.flags && a.exact === b.exact
}

const hashTextMatcher = (m: SerializedTextMatcher | undefined): number => {
  if (m === undefined) return 0
  let h = Hash.string(m.kind)
  h = Hash.combine(h, Hash.string(m.value))
  h = Hash.combine(h, Hash.hash(m.flags))
  return Hash.combine(h, Hash.hash(m.exact))
}

const roleOptionsEqual = (
  a: SerializedRoleOptions | undefined,
  b: SerializedRoleOptions | undefined
): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    textMatcherEqual(a.name, b.name) &&
    a.checked === b.checked &&
    a.disabled === b.disabled &&
    a.expanded === b.expanded &&
    a.pressed === b.pressed &&
    a.selected === b.selected &&
    Equal.equals(a.level, b.level) &&
    a.includeHidden === b.includeHidden
  )
}

const hashRoleOptions = (o: SerializedRoleOptions | undefined): number => {
  if (o === undefined) return 0
  let h = hashTextMatcher(o.name)
  h = Hash.combine(h, Hash.hash(o.checked))
  h = Hash.combine(h, Hash.hash(o.disabled))
  h = Hash.combine(h, Hash.hash(o.expanded))
  h = Hash.combine(h, Hash.hash(o.pressed))
  h = Hash.combine(h, Hash.hash(o.selected))
  h = Hash.combine(h, Hash.hash(o.level))
  return Hash.combine(h, Hash.hash(o.includeHidden))
}

const specsEqual = (a: LocatorSpec | undefined, b: LocatorSpec | undefined): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined || a._tag !== b._tag) return false
  switch (a._tag) {
    case "Css":
      return a.selector === (b as typeof a).selector
    case "Role":
      return a.role === (b as typeof a).role && roleOptionsEqual(a.options, (b as typeof a).options)
    case "Text":
    case "Label":
    case "Placeholder":
    case "TestId":
      return textMatcherEqual(a.matcher, (b as typeof a).matcher)
    case "Chain":
      return specsEqual(a.parent, (b as typeof a).parent) && specsEqual(a.child, (b as typeof a).child)
    case "Filter": {
      const other = b as typeof a
      return (
        specsEqual(a.base, other.base) &&
        specsEqual(a.has, other.has) &&
        specsEqual(a.hasNot, other.hasNot) &&
        textMatcherEqual(a.hasText, other.hasText) &&
        textMatcherEqual(a.hasNotText, other.hasNotText)
      )
    }
    case "And":
    case "Or":
      return specsEqual(a.left, (b as typeof a).left) && specsEqual(a.right, (b as typeof a).right)
    case "Nth":
      return Equal.equals(a.index, (b as typeof a).index) && specsEqual(a.base, (b as typeof a).base)
    case "InFrame":
      return frameChainsEqual(a.frameChain, (b as typeof a).frameChain) && specsEqual(a.inner, (b as typeof a).inner)
  }
}

const hashSpec = (spec: LocatorSpec | undefined): number => {
  if (spec === undefined) return 0
  let h = Hash.string(spec._tag)
  switch (spec._tag) {
    case "Css":
      return Hash.combine(h, Hash.string(spec.selector))
    case "Role":
      h = Hash.combine(h, Hash.string(spec.role))
      return Hash.combine(h, hashRoleOptions(spec.options))
    case "Text":
    case "Label":
    case "Placeholder":
    case "TestId":
      return Hash.combine(h, hashTextMatcher(spec.matcher))
    case "Chain":
      h = Hash.combine(h, hashSpec(spec.parent))
      return Hash.combine(h, hashSpec(spec.child))
    case "Filter":
      h = Hash.combine(h, hashSpec(spec.base))
      h = Hash.combine(h, hashSpec(spec.has))
      h = Hash.combine(h, hashSpec(spec.hasNot))
      h = Hash.combine(h, hashTextMatcher(spec.hasText))
      return Hash.combine(h, hashTextMatcher(spec.hasNotText))
    case "And":
    case "Or":
      h = Hash.combine(h, hashSpec(spec.left))
      return Hash.combine(h, hashSpec(spec.right))
    case "Nth":
      h = Hash.combine(h, Hash.number(spec.index))
      return Hash.combine(h, hashSpec(spec.base))
    case "InFrame": {
      for (const frame of spec.frameChain) {
        h = Hash.combine(h, hashSpec(frame))
      }
      return Hash.combine(h, hashSpec(spec.inner))
    }
  }
}

const frameChainsEqual = (
  a: ReadonlyArray<LocatorSpec>,
  b: ReadonlyArray<LocatorSpec>
): boolean => a.length === b.length && a.every((item, i) => specsEqual(item, b[i]))

const chainSpec = (parent: LocatorSpec, child: LocatorSpec): LocatorSpec =>
  parent._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: parent.frameChain, inner: { _tag: "Chain", parent: parent.inner, child } }
    : { _tag: "Chain", parent, child }

const filterSpec = (
  base: LocatorSpec,
  options: {
    readonly has?: LocatorSpec | undefined
    readonly hasNot?: LocatorSpec | undefined
    readonly hasText?: SerializedTextMatcher | undefined
    readonly hasNotText?: SerializedTextMatcher | undefined
  }
): LocatorSpec =>
  base._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: base.frameChain, inner: { _tag: "Filter", base: base.inner, ...options } }
    : { _tag: "Filter", base, ...options }

const nthSpec = (base: LocatorSpec, index: number): LocatorSpec =>
  base._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: base.frameChain, inner: { _tag: "Nth", base: base.inner, index } }
    : { _tag: "Nth", base, index }

const LocatorProto = {
  [LocatorTypeId]: LocatorTypeId,
  ...Inspectable.BaseProto,
  toJSON(this: Locator.Locator): unknown {
    const description = getDescription(this)
    return description === undefined
      ? {
        _id: "ibsen/Locator",
        selector: this.selector
      }
      : {
        _id: "ibsen/Locator",
        selector: this.selector,
        description
      }
  },
  [Equal.symbol](this: Locator.Locator, that: unknown): boolean {
    if (!Predicate.hasProperty(that, LocatorTypeId)) return false
    const other = that as Locator.Locator
    return (
      getInvalidReason(this) === getInvalidReason(other) &&
      getDescription(this) === getDescription(other) &&
      specsEqual(getSpec(this), getSpec(other))
    )
  },
  [Hash.symbol](this: Locator.Locator): number {
    let h = Hash.string("ibsen/Locator")
    h = Hash.combine(h, Hash.hash(getInvalidReason(this)))
    h = Hash.combine(h, Hash.hash(getDescription(this)))
    h = Hash.combine(h, hashSpec(getSpec(this)))
    return Hash.optimize(h)
  },
  pipe(this: Locator.Locator) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const makePureLocator = (
  spec: LocatorSpec,
  invalidReason?: string | undefined,
  description?: string | undefined
): Locator.Locator => {
  const self = Object.create(LocatorProto)
  self.selector = formatLocatorSpec(spec)
  if (description !== undefined) {
    self.description = description
  }
  self[SpecSymbol] = spec
  self[InvalidReasonSymbol] = invalidReason
  self[DescriptionSymbol] = description
  return self
}

/** @internal */
export const describeLocator = (base: Locator.Locator, label: string): Locator.Locator =>
  makePureLocator(getSpec(base), getInvalidReason(base), label)

/** @internal */
export const css = (selector: string): Locator.Locator => makePureLocator({ _tag: "Css", selector })

/** @internal */
export const role = (roleName: Locator.AriaRole, options?: RoleInputOptions | undefined): Locator.Locator =>
  makePureLocator({ _tag: "Role", role: roleName, options: serializeRoleOptions(options) })

/** @internal */
export const text = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Text", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const label = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Label", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const placeholder = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Placeholder", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const testId = (id: string | RegExp): Locator.Locator =>
  makePureLocator({ _tag: "TestId", matcher: serializeTextMatcher(id, true) })

/** @internal */
export const findLocator = (parent: Locator.Locator, child: Locator.Locator): Locator.Locator => {
  const invalid = getInvalidReason(parent) ?? getInvalidReason(child)
  const description = getDescription(child)
  const pSpec = getSpec(parent)
  const cSpec = getSpec(child)
  if (cSpec._tag === "InFrame") {
    const [firstFrame, ...restFrames] = cSpec.frameChain
    if (pSpec._tag === "InFrame") {
      return makePureLocator(
        {
          _tag: "InFrame",
          frameChain: [...pSpec.frameChain, { _tag: "Chain", parent: pSpec.inner, child: firstFrame }, ...restFrames],
          inner: cSpec.inner
        },
        invalid,
        description
      )
    }
    return makePureLocator(
      {
        _tag: "InFrame",
        frameChain: [{ _tag: "Chain", parent: pSpec, child: firstFrame }, ...restFrames],
        inner: cSpec.inner
      },
      invalid,
      description
    )
  }
  return makePureLocator(chainSpec(pSpec, cSpec), invalid, description)
}

/** @internal */
export const inFrameLocator = (target: Locator.Locator, frame: Locator.Locator): Locator.Locator => {
  const invalid = getInvalidReason(target) ?? getInvalidReason(frame)
  const frameParts = splitFrameChain(getSpec(frame))
  const targetParts = splitFrameChain(getSpec(target))
  return makePureLocator(
    {
      _tag: "InFrame",
      frameChain: [...frameParts.frameChain, frameParts.inner, ...targetParts.frameChain],
      inner: targetParts.inner
    },
    invalid,
    getDescription(target)
  )
}

/** @internal */
export const filterLocator = (
  base: Locator.Locator,
  options: {
    readonly has?: Locator.Locator | undefined
    readonly hasNot?: Locator.Locator | undefined
    readonly hasText?: string | RegExp | undefined
    readonly hasNotText?: string | RegExp | undefined
  }
): Locator.Locator => {
  const spec = getSpec(base)
  const invalidReason = getInvalidReason(base)
  const baseChain = splitFrameChain(spec).frameChain

  const resolveSub = (
    other: Locator.Locator
  ): { readonly spec: LocatorSpec; readonly invalid?: string | undefined } => {
    const otherSpec = getSpec(other)
    const otherInvalid = getInvalidReason(other)
    if (otherInvalid !== undefined) return { spec: otherSpec, invalid: otherInvalid }
    const sub = splitFrameChain(otherSpec)
    if (sub.frameChain.length === 0) {
      return { spec: sub.inner }
    }
    if (
      baseChain.length <= sub.frameChain.length &&
      baseChain.every((fc, i) => specsEqual(fc, sub.frameChain[i]))
    ) {
      return { spec: wrapSpec(sub.frameChain.slice(baseChain.length), sub.inner) }
    }
    return { spec: otherSpec, invalid: "Cannot combine locators belonging to different frames" }
  }

  const resolvedHas = options.has !== undefined ? resolveSub(options.has) : undefined
  const resolvedHasNot = options.hasNot !== undefined ? resolveSub(options.hasNot) : undefined
  const nextInvalid = invalidReason ?? resolvedHas?.invalid ?? resolvedHasNot?.invalid
  return makePureLocator(
    filterSpec(spec, {
      has: resolvedHas?.spec,
      hasNot: resolvedHasNot?.spec,
      hasText: options.hasText !== undefined ? serializeTextMatcher(options.hasText) : undefined,
      hasNotText: options.hasNotText !== undefined ? serializeTextMatcher(options.hasNotText) : undefined
    }),
    nextInvalid,
    getDescription(base)
  )
}

/** @internal */
export const combineLocator = (
  tag: "And" | "Or",
  left: Locator.Locator,
  right: Locator.Locator
): Locator.Locator => {
  const leftSpec = getSpec(left)
  const rightSpec = getSpec(right)
  const invalid = getInvalidReason(left) ?? getInvalidReason(right)
  const leftParts = splitFrameChain(leftSpec)
  const rightParts = splitFrameChain(rightSpec)
  if (invalid !== undefined) {
    return makePureLocator({ _tag: tag, left: leftSpec, right: rightSpec }, invalid)
  }
  if (!frameChainsEqual(leftParts.frameChain, rightParts.frameChain)) {
    return makePureLocator(
      { _tag: tag, left: leftSpec, right: rightSpec },
      "Cannot combine locators belonging to different frames"
    )
  }
  return makePureLocator(
    wrapSpec(leftParts.frameChain, { _tag: tag, left: leftParts.inner, right: rightParts.inner }),
    undefined
  )
}

/** @internal */
export const nthLocator = (base: Locator.Locator, index: number): Locator.Locator =>
  makePureLocator(nthSpec(getSpec(base), index), getInvalidReason(base), getDescription(base))

const STRICT_MODE_ENVELOPE_TAG = "__ibsen_locator_envelope__" as const

/** @internal */
export const HELPER_GLOBAL_KEY = "__ibsen_locator_v2"

/**
 * Self-contained browser-side helper factory installed on
 * `globalThis[Symbol.for("__ibsen_locator_v2")]` on first call per
 * execution context so subsequent locator invocations send only a tiny invoker.
 *
 * @internal
 */
export const RESOLVE_HELPER_SOURCE = `
const __installHelper = () => {
const __strictModeErr = Symbol();
const isVisible = (el) => {
  if (!el || !el.isConnected) return false;
  const win = el.ownerDocument && el.ownerDocument.defaultView;
  if (!win) return false;
  const style = win.getComputedStyle(el);
  if (!style || style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};
const closestComposed = (el, selector) => {
  let cur = el;
  while (cur) {
    try {
      if (cur.closest) {
        const hit = cur.closest(selector);
        if (hit) return hit;
      } else if (cur.matches && cur.matches(selector)) {
        return cur;
      }
    } catch {}
    const root = cur.getRootNode ? cur.getRootNode() : null;
    cur = root && root.host ? root.host : null;
  }
  return null;
};
const containsComposed = (ancestor, node) => {
  if (!ancestor || !node) return false;
  if (ancestor === node) return true;
  if (ancestor.contains) {
    try { if (ancestor.contains(node)) return true; } catch {}
  }
  let cur = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.assignedSlot || cur.parentNode || cur.host || null;
  }
  return false;
};
const isDisabled = (el) => {
  if (!el) return false;
  if (el.disabled === true) return true;
  if (el.matches) {
    try { if (el.matches(":disabled")) return true; } catch {}
  }
  if (el.getAttribute && String(el.getAttribute("aria-disabled") || "").toLowerCase() === "true") return true;
  if (closestComposed(el, '[inert],[aria-disabled="true" i]')) return true;
  return false;
};
const isAriaHiddenOrInert = (el) => {
  if (!el) return false;
  if (el.getAttribute && String(el.getAttribute("aria-hidden") || "").toLowerCase() === "true") return true;
  if (el.hasAttribute && el.hasAttribute("inert")) return true;
  return Boolean(closestComposed(el, '[aria-hidden="true" i],[inert]'));
};
const NON_TEXT_TAGS = new Set(["script", "style", "noscript", "template", "head", "title", "meta", "link"]);
const NON_FILLABLE_INPUT_TYPES = new Set([
  "file",
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "image",
  "hidden"
]);
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset"]);
const isNonTextElement = (el) => {
  const tag = (el && el.tagName ? el.tagName : "").toLowerCase();
  return NON_TEXT_TAGS.has(tag) || Boolean(el && el.closest && el.closest("script,style,noscript,template,head"));
};
const rootHasOpenShadow = (root) => {
  if (root.shadowRoot) return true;
  if (typeof root.getElementsByTagName === "function") {
    const all = root.getElementsByTagName("*");
    if (all && all.length > 0) {
      for (let i = 0, n = all.length; i < n; i++) {
        if (all[i].shadowRoot) return true;
      }
      return false;
    }
  }
  const startChildren = root.nodeType === 9
    ? (root.documentElement ? [root.documentElement] : null)
    : root.children;
  if (!startChildren) return false;
  const scan = [];
  for (let i = startChildren.length - 1; i >= 0; i--) scan.push(startChildren[i]);
  while (scan.length > 0) {
    const cur = scan.pop();
    if (!cur) continue;
    if (cur.shadowRoot) return true;
    const kids = cur.children;
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) scan.push(kids[i]);
    }
  }
  return false;
};
const queryAll = (root, selector) => {
  if (!root || !root.querySelectorAll) return [];
  if (selector.indexOf(":scope") !== -1 || !rootHasOpenShadow(root)) {
    return Array.from(root.querySelectorAll(selector));
  }
  const out = [];
  const walk = (scopeRoot) => {
    const matched = selector === "*" ? null : new Set(scopeRoot.querySelectorAll(selector));
    const kids = scopeRoot.nodeType === 9
      ? (scopeRoot.documentElement ? [scopeRoot.documentElement] : null)
      : scopeRoot.children;
    if (!kids) return;
    const visitEl = (el) => {
      if (matched === null || matched.has(el)) out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
      const ch = el.children;
      if (ch) {
        for (let i = 0; i < ch.length; i++) visitEl(ch[i]);
      }
    };
    for (let i = 0; i < kids.length; i++) visitEl(kids[i]);
  };
  if (root.shadowRoot) walk(root.shadowRoot);
  walk(root);
  return out;
};
const isFillableControl = (el) => {
  const tag = (el && el.tagName ? el.tagName : "").toLowerCase();
  if (tag === "textarea") return true;
  if (tag !== "input") return false;
  const inputType = ((el.getAttribute && el.getAttribute("type")) || "text").toLowerCase();
  return !NON_FILLABLE_INPUT_TYPES.has(inputType);
};
const isHitUnobscured = (el, cx, cy) => {
  const doc = el && el.ownerDocument;
  if (!doc || typeof doc.elementFromPoint !== "function") return true;
  let hit = doc.elementFromPoint(cx, cy);
  if (hit === undefined) return true;
  if (hit === null) return false;
  while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
    const inner = hit.shadowRoot.elementFromPoint(cx, cy);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (containsComposed(el, hit)) return true;
  const lbl = closestComposed(hit, "label");
  if (lbl && (lbl.control === el || (el.labels && Array.prototype.indexOf.call(el.labels, lbl) !== -1))) {
    return true;
  }
  return false;
};
const normalizeText = (actual) => String(actual ?? "").replace(/\\s+/g, " ").trim();
const extractRegexNeedle = (source, flags) => {
  if (flags && flags.indexOf("v") !== -1) return null;
  let out = "";
  let i = 0;
  const len = source.length;
  const isOptAt = (idx) => {
    if (idx >= len) return false;
    const c = source[idx];
    return c === "?" || c === "*" || (c === "{" && source[idx + 1] === "0");
  };
  while (i < len) {
    const ch = source[i];
    if (ch === "|") return null;
    if (ch === "\\\\") {
      if (i + 1 >= len) return null;
      const nx = source[i + 1];
      if ("bBdDwWsSnrtfv".indexOf(nx) !== -1) {
        i += 2;
        continue;
      }
      if ((nx >= "a" && nx <= "z") || (nx >= "A" && nx <= "Z") || (nx >= "0" && nx <= "9")) {
        return null;
      }
      const code = nx.charCodeAt(0);
      i += 2;
      if (!isOptAt(i) && code > 32 && code < 127) out += nx.toLowerCase();
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < len && source[i] !== "]") {
        if (source[i] === "\\\\") i += 2;
        else i++;
      }
      if (i < len) i++;
      continue;
    }
    if (ch === "(") {
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        const c = source[i];
        if (c === "\\\\") i += 2;
        else if (c === "[") {
          i++;
          while (i < len && source[i] !== "]") {
            if (source[i] === "\\\\") i += 2;
            else i++;
          }
          if (i < len) i++;
        } else if (c === "(") { depth++; i++; }
        else if (c === ")") { depth--; i++; }
        else i++;
      }
      continue;
    }
    if (ch === "{") {
      while (i < len && source[i] !== "}") i++;
      if (i < len) i++;
      continue;
    }
    if (ch === "." || ch === "^" || ch === "$" || ch === "+" || ch === "*" || ch === "?") {
      i++;
      continue;
    }
    const code = ch.charCodeAt(0);
    i++;
    if (!isOptAt(i) && code > 32 && code < 127) out += ch.toLowerCase();
  }
  return out.length >= 2 ? out : null;
};
const hasSubsequence = (haystack, needle) => {
  let pos = 0;
  for (let i = 0; i < needle.length; i++) {
    pos = haystack.indexOf(needle[i], pos);
    if (pos === -1) return false;
    pos++;
  }
  return true;
};
const mayHaveShadow = (el) => {
  if (el.shadowRoot) return true;
  if (el.tagName && el.tagName.indexOf("-") !== -1) return true;
  let count = 0;
  for (let c = el.firstElementChild; c !== null; c = c.nextElementSibling) {
    if (++count > 16 || c.shadowRoot || c.firstElementChild !== null || (c.tagName && c.tagName.indexOf("-") !== -1)) {
      return true;
    }
  }
  return false;
};
const isPureAscii = (s) => {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return false;
  }
  return true;
};
const compileMatcher = (matcher) => {
  if (matcher.kind === "regex") {
    const flags = (matcher.flags || "").replace(/g/g, "");
    const sticky = flags.includes("y");
    const re = new RegExp(matcher.value, flags);
    const needle = extractRegexNeedle(matcher.value, flags);
    return {
      needle,
      testNorm: (norm) => { if (sticky) re.lastIndex = 0; return re.test(norm); },
      test: (actual) => { if (sticky) re.lastIndex = 0; return re.test(normalizeText(actual)); }
    };
  }
  if (matcher.exact) {
    const val = matcher.value;
    const valLower = val.toLowerCase();
    const stripped = valLower.replace(/\\s+/g, "");
    const needle = stripped.length >= 2 && !/[^\\x00-\\x7f]/.test(stripped) ? stripped : null;
    return {
      needle,
      testNorm: (norm) => norm === val,
      test: (actual) => normalizeText(actual) === val
    };
  }
  const valLower = matcher.value.toLowerCase();
  const stripped = valLower.replace(/\\s+/g, "");
  const needle = stripped.length >= 2 && !/[^\\x00-\\x7f]/.test(stripped) ? stripped : null;
  return {
    needle,
    testNorm: (norm) => norm.toLowerCase().includes(valLower),
    test: (actual) => normalizeText(actual).toLowerCase().includes(valLower)
  };
};
const couldMatchText = (el, compiled) => {
  const needle = compiled.needle;
  if (!needle || mayHaveShadow(el)) return true;
  const tc = el.textContent || "";
  if (hasSubsequence(tc.toLowerCase(), needle)) return true;
  return !isPureAscii(tc);
};
const cssStr = (s) => '"' + String(s).replace(/[\\\\"\\n\\r\\f\\0]/g, (c) => c === "\\\\" ? "\\\\\\\\" : c === '"' ? '\\\\"' : "\\\\" + c.charCodeAt(0).toString(16) + " ") + '"';
const ROLE_SELECTORS = Object.assign(Object.create(null), {
  link: "a[href],[role]",
  button: 'button,input[type="button" i],input[type="submit" i],input[type="reset" i],input[type="image" i],[role]',
  checkbox: 'input[type="checkbox" i],[role]',
  radio: 'input[type="radio" i],[role]',
  searchbox: 'input[type="search" i],[role]',
  slider: 'input[type="range" i],[role]',
  spinbutton: 'input[type="number" i],[role]',
  textbox: "input,textarea,[role]",
  listbox: "select,[role]",
  combobox: "select,[role]",
  img: "img,[role]",
  navigation: "nav,[role]",
  main: "main,[role]",
  list: "ul,ol,[role]",
  listitem: "li,[role]",
  table: "table,[role]",
  row: "tr,[role]",
  cell: "td,[role]",
  gridcell: "td,[role]",
  dialog: "dialog,[role]",
  option: "option,[role]",
  heading: "h1,h2,h3,h4,h5,h6,[role]"
});
const implicitRole = (el) => {
  const explicit = el.getAttribute && el.getAttribute("role");
  if (explicit) {
    const trimmed = explicit.trim();
    if (trimmed) return trimmed.split(/\\s+/)[0].toLowerCase();
  }
  const tag = (el.tagName || "").toLowerCase();
  switch (tag) {
    case "a": return el.hasAttribute("href") ? "link" : "";
    case "button": return "button";
    case "input": {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (
        t === "hidden" ||
        t === "file" ||
        t === "date" ||
        t === "datetime-local" ||
        t === "month" ||
        t === "time" ||
        t === "week" ||
        t === "color" ||
        t === "password"
      ) return "";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "search") return "searchbox";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      return "textbox";
    }
    case "textarea": return "textbox";
    case "select": return el.multiple || el.size > 1 ? "listbox" : "combobox";
    case "img": {
      const alt = el.getAttribute && el.getAttribute("alt");
      if (
        alt === "" &&
        !(el.getAttribute("aria-label") || "").trim() &&
        !(el.getAttribute("aria-labelledby") || "").trim() &&
        !(el.getAttribute("title") || "").trim()
      ) return "presentation";
      return "img";
    }
    case "nav": return "navigation";
    case "main": return "main";
    case "ul": case "ol": return "list";
    case "li": return "listitem";
    case "table": return "table";
    case "tr": return "row";
    case "td": {
      const container = el.closest && el.closest('table,[role="table"],[role="grid"],[role="treegrid"]');
      const cRole = container && container.getAttribute ? (container.getAttribute("role") || "").toLowerCase() : "";
      return cRole === "grid" || cRole === "treegrid" ? "gridcell" : "cell";
    }
    case "dialog": return "dialog";
    case "option": return "option";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
    default: return "";
  }
};
const resolveLabelledByText = (el, doc) => {
  const labelledBy = el.getAttribute && el.getAttribute("aria-labelledby");
  if (!labelledBy) return "";
  const rootNode = el.getRootNode ? el.getRootNode() : doc;
  const parts = labelledBy.trim().split(/\\s+/).map((id) => {
    const ref = (rootNode && rootNode.getElementById && rootNode.getElementById(id)) || (doc && doc.getElementById && doc.getElementById(id));
    return ref ? (ref.textContent || "") : "";
  });
  return parts.join(" ").trim();
};
const parseAriaTriBool = (raw) => {
  if (raw === null || raw === undefined) return undefined;
  const lower = String(raw).trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return undefined;
};
const matchesAccessibleName = (el, nameMatcher, hasLabels) => {
  const doc = el.ownerDocument;
  const labelledByText = resolveLabelledByText(el, doc);
  if (labelledByText) return nameMatcher.test(labelledByText);
  const ariaLabel = el.getAttribute && el.getAttribute("aria-label");
  if (ariaLabel && ariaLabel.trim()) return nameMatcher.test(ariaLabel);
  if ((hasLabels || (el.getRootNode && el.getRootNode() !== doc)) && el.labels && el.labels.length > 0) {
    const labelText = Array.from(el.labels).map((l) => l.textContent || "").join(" ").trim();
    if (labelText) return nameMatcher.test(labelText);
  }
  const tag = (el.tagName || "").toLowerCase();
  const inputType = tag === "input" ? (el.getAttribute && el.getAttribute("type") || "text").toLowerCase() : "";
  if (tag === "img" || tag === "area" || (tag === "input" && inputType === "image")) {
    const alt = el.getAttribute && el.getAttribute("alt");
    if (alt && alt.trim()) return nameMatcher.test(alt);
  }
  if (tag === "input" && BUTTON_INPUT_TYPES.has(inputType)) {
    const btnVal = el.value || (inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "");
    if (btnVal && String(btnVal).trim()) return nameMatcher.test(btnVal);
  }
  const title = el.getAttribute && el.getAttribute("title");
  const hasTitle = Boolean(title && title.trim());
  if (tag !== "input" && tag !== "textarea" && tag !== "select") {
    if (!hasTitle && !couldMatchText(el, nameMatcher)) return false;
    const text = el.innerText !== undefined ? el.innerText : (el.textContent || "");
    if (text && text.trim()) return nameMatcher.test(text);
  }
  if (tag === "input" || tag === "textarea") {
    const placeholder = el.getAttribute && el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return nameMatcher.test(placeholder);
  }
  if (hasTitle) return nameMatcher.test(title);
  return nameMatcher.test("");
};
const dedupe = (els) => {
  if (els.length <= 1) return els;
  const out = [];
  const seen = new Set();
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (el && !seen.has(el)) { seen.add(el); out.push(el); }
  }
  return out;
};
const resolve = (root, spec) => {
  const textCache = new WeakMap();
  const getElementText = (el) => {
    let cached = textCache.get(el);
    if (cached === undefined) {
      const raw = el.innerText !== undefined ? el.innerText : (el.textContent || "");
      cached = normalizeText(raw);
      textCache.set(el, cached);
    }
    return cached;
  };
  const resolveInner = (r, s) => {
    const doc = r.nodeType === 9 ? r : r.ownerDocument;
    switch (s._tag) {
      case "Css":
        return queryAll(r, s.selector);
      case "Role": {
        const opts = s.options || {};
        const nameMatcher = opts.name ? compileMatcher(opts.name) : null;
        const hasLabels = nameMatcher ? (doc && doc.getElementsByTagName ? doc.getElementsByTagName("label").length > 0 || Boolean(r.shadowRoot) : true) : false;
        const sel = ROLE_SELECTORS[s.role] || (s.role ? "[role]" : "*");
        const candidates = queryAll(r, sel);
        const out = [];
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          if (implicitRole(el) !== s.role) continue;
          if (opts.disabled !== undefined && isDisabled(el) !== opts.disabled) continue;
          if (opts.checked !== undefined && Boolean(el.checked || el.getAttribute("aria-checked") === "true") !== opts.checked) continue;
          if (opts.expanded !== undefined && parseAriaTriBool(el.getAttribute("aria-expanded")) !== opts.expanded) continue;
          if (opts.pressed !== undefined && parseAriaTriBool(el.getAttribute("aria-pressed")) !== opts.pressed) continue;
          if (opts.selected !== undefined && Boolean(el.selected || el.getAttribute("aria-selected") === "true") !== opts.selected) continue;
          if (opts.level !== undefined) {
            const ariaLevel = el.getAttribute("aria-level");
            const tagLevel = /^h([1-6])$/i.exec(el.tagName || "");
            const level = ariaLevel ? Number(ariaLevel) : (tagLevel ? Number(tagLevel[1]) : undefined);
            if (level !== opts.level) continue;
          }
          if (nameMatcher && !matchesAccessibleName(el, nameMatcher, hasLabels)) continue;
          if (!opts.includeHidden && (!isVisible(el) || isAriaHiddenOrInert(el))) continue;
          out.push(el);
        }
        return out;
      }
      case "Text": {
        const m = compileMatcher(s.matcher);
        const nodes = queryAll(r, "*");
        const out = [];
        const matchedVisible = new Set();
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (isNonTextElement(el)) continue;
          if (!couldMatchText(el, m) || !m.testNorm(getElementText(el))) continue;
          const elVisible = isVisible(el);
          if (!elVisible && matchedVisible.size > 0) {
            let underVisible = false;
            let anc = el.assignedSlot || el.parentNode || el.host || null;
            while (anc) {
              if (matchedVisible.has(anc)) { underVisible = true; break; }
              anc = anc.assignedSlot || anc.parentNode || anc.host || null;
            }
            if (underVisible) continue;
          }
          const kids = el.children;
          let childMatches = false;
          if (kids) {
            for (let j = 0; j < kids.length; j++) {
              const kid = kids[j];
              if (isNonTextElement(kid)) continue;
              if (elVisible && !isVisible(kid)) continue;
              if (couldMatchText(kid, m) && m.testNorm(getElementText(kid))) { childMatches = true; break; }
            }
          }
          if (!childMatches && el.shadowRoot && el.shadowRoot.children) {
            const sKids = el.shadowRoot.children;
            for (let j = 0; j < sKids.length; j++) {
              const kid = sKids[j];
              if (isNonTextElement(kid)) continue;
              if (elVisible && !isVisible(kid)) continue;
              if (couldMatchText(kid, m) && m.testNorm(getElementText(kid))) { childMatches = true; break; }
            }
          }
          if (!childMatches) {
            out.push(el);
            if (elVisible) matchedVisible.add(el);
          }
        }
        return out;
      }
      case "Label": {
        const m = compileMatcher(s.matcher);
        const isRootDoc = r.nodeType === 9;
        const inScope = (el) => Boolean(el && (isRootDoc || containsComposed(r, el)));
        const nodes = queryAll(
          r,
          isRootDoc
            ? "label,[aria-label],[aria-labelledby]"
            : "label,[aria-label],[aria-labelledby],input,textarea,select,button,meter,output,progress"
        );
        const out = [];
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const tag = el.tagName ? el.tagName.toLowerCase() : "";
          if (tag === "label") {
            if (m.test(el.textContent || "")) {
              let target = el.control || null;
              if (!target) {
                const forId = el.getAttribute("for");
                const rootNode = el.getRootNode ? el.getRootNode() : doc;
                target = forId
                  ? ((rootNode && rootNode.getElementById && rootNode.getElementById(forId)) || (doc && doc.getElementById && doc.getElementById(forId)))
                  : el.querySelector("input,textarea,select");
              }
              if (inScope(target)) out.push(target);
            }
          } else {
            const labelledByText = resolveLabelledByText(el, doc);
            if (labelledByText) {
              if (m.test(labelledByText)) out.push(el);
              continue;
            }
            const ariaLabel = el.getAttribute && el.getAttribute("aria-label");
            if (ariaLabel && ariaLabel.trim()) {
              if (m.test(ariaLabel)) out.push(el);
              continue;
            }
            if (!isRootDoc && el.labels && el.labels.length > 0) {
              const labelsArr = Array.from(el.labels);
              const combined = labelsArr.map((l) => l.textContent || "").join(" ").trim();
              if (labelsArr.some((l) => m.test(l.textContent || "")) || m.test(combined)) out.push(el);
            }
          }
        }
        return dedupe(out);
      }
      case "Placeholder": {
        const m = compileMatcher(s.matcher);
        const nodes = queryAll(r, "[placeholder]");
        const out = [];
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (m.test(el.getAttribute("placeholder"))) out.push(el);
        }
        return out;
      }
      case "TestId": {
        if (s.matcher.kind === "string" && s.matcher.exact) {
          return queryAll(r, "[data-testid=" + cssStr(s.matcher.value) + "]");
        }
        const m = compileMatcher(s.matcher);
        const nodes = queryAll(r, "[data-testid]");
        const out = [];
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const attr = el.getAttribute("data-testid") || "";
          if (s.matcher.kind === "regex" ? m.testNorm(attr) : m.test(attr)) out.push(el);
        }
        return out;
      }
      case "Chain": {
        const parents = resolveInner(r, s.parent);
        if (parents.length === 0) return [];
        if (parents.length === 1) return resolveInner(parents[0], s.child);
        const out = [];
        for (let i = 0; i < parents.length; i++) {
          const children = resolveInner(parents[i], s.child);
          for (let j = 0; j < children.length; j++) out.push(children[j]);
        }
        return dedupe(out);
      }
      case "Filter": {
        const base = resolveInner(r, s.base);
        const hasTextMatcher = s.hasText ? compileMatcher(s.hasText) : null;
        const hasNotTextMatcher = s.hasNotText ? compileMatcher(s.hasNotText) : null;
        const out = [];
        for (let i = 0; i < base.length; i++) {
          const el = base[i];
          if (s.has && resolveInner(el, s.has).length === 0) continue;
          if (s.hasNot && resolveInner(el, s.hasNot).length > 0) continue;
          if (hasTextMatcher && (!couldMatchText(el, hasTextMatcher) || !hasTextMatcher.testNorm(getElementText(el)))) continue;
          if (hasNotTextMatcher && couldMatchText(el, hasNotTextMatcher) && hasNotTextMatcher.testNorm(getElementText(el))) continue;
          out.push(el);
        }
        return out;
      }
      case "And": {
        const left = resolveInner(r, s.left);
        if (left.length === 0) return [];
        const rightSet = new Set(resolveInner(r, s.right));
        return left.filter((el) => rightSet.has(el));
      }
      case "Or":
        return dedupe([...resolveInner(r, s.left), ...resolveInner(r, s.right)]);
      case "Nth": {
        const all = resolveInner(r, s.base);
        const idx = s.index < 0 ? all.length + s.index : s.index;
        return idx >= 0 && idx < all.length ? [all[idx]] : [];
      }
      case "InFrame": {
        let current = r;
        for (let i = 0; i < s.frameChain.length; i++) {
          const frames = resolveInner(current, s.frameChain[i]);
          if (frames.length === 0) return [];
          if (frames.length > 1) {
            throw { [__strictModeErr]: true, count: frames.length };
          }
          const iframe = frames[0];
          if (!iframe || !iframe.contentDocument) return [];
          current = iframe.contentDocument;
        }
        return resolveInner(current, s.inner);
      }
    }
    return [];
  };
  return resolveInner(root, spec);
};
const waitUntil = ${InternalJs.DOM_WAIT_UNTIL_EXPR};
const __wrap = (value) => value !== null && typeof value === "object" ? { ${STRICT_MODE_ENVELOPE_TAG}: true, ok: true, value } : value;
const __onErr = (err) => { if (err && err[__strictModeErr] === true) return { ${STRICT_MODE_ENVELOPE_TAG}: true, ok: false, strictModeCount: err.count }; throw err; };
const run = (fn) => {
  try {
    const res = fn();
    if (res !== null && (typeof res === "object" || typeof res === "function") && typeof res.then === "function") {
      return res.then(__wrap, __onErr);
    }
    return __wrap(res);
  } catch (err) {
    return __onErr(err);
  }
};
const viewportOffset = (el, toTop) => {
  let x = 0, y = 0, hopsAboveWindow = 0;
  let win = el.ownerDocument && el.ownerDocument.defaultView;
  const selfWin = typeof window !== "undefined" ? window : null;
  let reachedSelf = win === selfWin;
  let atTop = true;
  while (win) {
    if (!toTop && reachedSelf) break;
    if (toTop) {
      let isTop = false;
      try { isTop = win === win.top; } catch {}
      if (isTop) break;
    }
    let frameEl = null;
    try { frameEl = win.frameElement; } catch {}
    if (!frameEl) {
      if (toTop) atTop = false;
      break;
    }
    const r = frameEl.getBoundingClientRect();
    const pWin = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
    const cs = pWin && pWin.getComputedStyle ? pWin.getComputedStyle(frameEl) : null;
    const bl = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
    const bt = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
    const pl = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
    const pt = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
    x += r.left + bl + pl;
    y += r.top + bt + pt;
    if (reachedSelf) hopsAboveWindow++;
    win = pWin;
    if (win === selfWin) reachedSelf = true;
  }
  const scrollX = toTop && atTop && win ? (win.scrollX || 0) : undefined;
  const scrollY = toTop && atTop && win ? (win.scrollY || 0) : undefined;
  return { x, y, atTop, hopsAboveWindow, scrollX, scrollY };
};
const __helper = { resolve, isVisible, isDisabled, isFillableControl, isHitUnobscured, waitUntil, viewportOffset, run, strictErr: __strictModeErr };
if (typeof globalThis !== "undefined") {
  try { globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] = __helper; } catch {}
}
return __helper;
};
const __h = (typeof globalThis !== "undefined" && globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")]) || __installHelper();
const { resolve, isVisible, isDisabled, isFillableControl, isHitUnobscured, waitUntil, viewportOffset, strictErr: __strictModeErr } = __h;
`

/** @internal */
export interface ElementHandle {
  readonly evaluate: <Args extends ReadonlyArray<unknown>, R>(
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly setInputFiles: (files: ReadonlyArray<string>) => Effect.Effect<void, BrowserError.BrowserError>
  readonly release: Effect.Effect<void>
}

/** @internal */
export interface LocatorDriver<Handle extends ElementHandle = ElementHandle> {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly isTransientError: (error: BrowserError.BrowserError) => boolean
  readonly getContextKey?: (() => unknown) | undefined
  readonly pointerCoordinateSpace?: "top-viewport" | "frame-viewport" | undefined
  readonly getFrameViewportOffset?:
    | ((options?: {
      readonly skipParents?: number | undefined
      readonly syncHitTest?: boolean | undefined
    }) => Effect.Effect<Locator.Point, BrowserError.BrowserError>)
    | undefined
  readonly callFunction: <R>(
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<R, BrowserError.BrowserError>
  readonly resolveElementHandle: (
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<Handle | undefined, BrowserError.BrowserError>
  readonly dispatchClick: (
    point: Locator.Point,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly dispatchHover: (
    point: Locator.Point,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly keyboard: {
    readonly press: (
      key: string,
      options?: { readonly delay?: Duration.Input | undefined }
    ) => Effect.Effect<void, BrowserError.BrowserError>
    readonly type: (
      text: string | Redacted.Redacted<string>,
      options?: { readonly delay?: Duration.Input | undefined }
    ) => Effect.Effect<void, BrowserError.BrowserError>
  }
  readonly captureScreenshot: (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly clip?: Locator.BoundingBox | undefined
    readonly clipScrollOffset?: Locator.Point | undefined
    readonly omitBackground?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>
}

const MAX_TRANSIENT_RETRIES = 20

/** @internal */
export interface FrameLocatorOps<Handle extends ElementHandle = ElementHandle> {
  readonly withStrictHandle: <A>(
    locator: Locator.Locator,
    operation: string,
    use: (handle: Handle) => Effect.Effect<A, BrowserError.BrowserError>
  ) => Effect.Effect<A, BrowserError.BrowserError>
  readonly waitFor: (
    locator: Locator.Locator,
    state?: Locator.WaitState | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly count: (locator: Locator.Locator) => Effect.Effect<number, BrowserError.BrowserError>
  readonly all: (locator: Locator.Locator) => Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>
  readonly isVisible: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isHidden: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isEnabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isDisabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isChecked: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly boundingBox: (
    locator: Locator.Locator
  ) => Effect.Effect<Option.Option<Locator.BoundingBox>, BrowserError.BrowserError>
  readonly textContent: (
    locator: Locator.Locator
  ) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  readonly innerText: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly innerHTML: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly inputValue: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly getAttribute: (
    locator: Locator.Locator,
    name: string
  ) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  readonly allTextContents: (
    locator: Locator.Locator
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly allInnerTexts: (
    locator: Locator.Locator
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly click: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly dblclick: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly hover: (
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly focus: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly blur: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly fill: (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly clear: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly press: (
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly pressSequentially: (
    locator: Locator.Locator,
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly check: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly uncheck: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly selectOption: (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly setInputFiles: (
    locator: Locator.Locator,
    files: Locator.FileInput
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly scrollIntoViewIfNeeded: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly screenshot: (
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ) => Effect.Effect<Uint8Array, BrowserError.BrowserError>
  readonly evaluateElement: <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    ...args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly evaluateElementSchema: <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (element: Element, ...args: Args) => unknown,
    ...args: Args
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
  readonly evaluateAll: <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => R | Promise<R>,
    ...args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly evaluateAllSchema: <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => unknown,
    ...args: Args
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
}

/** @internal */
export const makeFrameLocatorOps = <Handle extends ElementHandle = ElementHandle>(
  driver: LocatorDriver<Handle>
): FrameLocatorOps<Handle> => {
  const retryTransient = <A>(
    effect: Effect.Effect<A, BrowserError.BrowserError>
  ): Effect.Effect<A, BrowserError.BrowserError> =>
    Effect.retry(effect, {
      times: MAX_TRANSIENT_RETRIES,
      schedule: InternalJs.pollSchedule,
      while: driver.isTransientError
    })

  const makeStrictModeError = (locator: Locator.Locator, count: number): BrowserError.BrowserError => {
    const label = getDescription(locator)
    return InternalErrors.fromReason(
      new BrowserError.StrictModeError(
        label !== undefined
          ? {
            selector: locator.selector,
            count,
            description: `Strict mode violation: locator "${label}" (${locator.selector}) resolved to ${count} elements`
          }
          : { selector: locator.selector, count }
      )
    )
  }

  const makeActionabilityError = (
    locator: Locator.Locator,
    action: string,
    detail: string
  ): BrowserError.BrowserError => {
    const label = getDescription(locator)
    return InternalErrors.fromReason(
      new BrowserError.ActionabilityError({
        selector: locator.selector,
        action,
        description: label !== undefined ? `[${label}] ${detail}` : detail
      })
    )
  }

  const withLocatorTimeout = (
    locator: Locator.Locator,
    operation: string
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | BrowserError.BrowserError, R> => {
    const label = getDescription(locator)
    const timed = InternalErrors.withDefaultTimeout(operation, locator.selector, driver.defaultTimeout)(effect)
    if (label === undefined) return timed
    return Effect.mapError(timed, (error) => {
      if (
        BrowserError.isBrowserError(error) &&
        error.reason._tag === "TimeoutError" &&
        error.reason.description === undefined
      ) {
        const target = `${error.reason.operation}("${label}" [${locator.selector}])`
        const description = error.reason.duration === undefined
          ? `${target} timed out`
          : `${target} timed out after ${error.reason.duration}`
        return InternalErrors.fromReason(
          new BrowserError.TimeoutError({
            operation: error.reason.operation,
            ...(error.reason.selector !== undefined ? { selector: error.reason.selector } : {}),
            ...(error.reason.duration !== undefined ? { duration: error.reason.duration } : {}),
            ...(error.reason.cause !== undefined ? { cause: error.reason.cause } : {}),
            description
          })
        )
      }
      return error
    })
  }

  const checkValid = (locator: Locator.Locator, action: string): Effect.Effect<void, BrowserError.BrowserError> => {
    const invalidReason = getInvalidReason(locator)
    return invalidReason !== undefined
      ? Effect.fail(makeActionabilityError(locator, action, invalidReason))
      : Effect.void
  }

  let helperPrimed = false
  let primedContextKey: unknown = undefined

  const isHelperPrimed = (): boolean => {
    if (!helperPrimed) return false
    if (driver.getContextKey !== undefined) {
      const key = driver.getContextKey()
      if (key === undefined || key !== primedContextKey) {
        helperPrimed = false
        primedContextKey = undefined
        return false
      }
    }
    return true
  }

  const markHelperPrimed = (contextKey: unknown): void => {
    if (driver.getContextKey === undefined || contextKey !== undefined) {
      helperPrimed = true
      primedContextKey = contextKey
    }
  }

  const buildFullHelperDecl = (body: string): string =>
    `function(spec, ...extra) { ${RESOLVE_HELPER_SOURCE}\nreturn __h.run(() => { ${body} }); }`

  const buildCachedHelperDecl = (body: string): string =>
    `function(spec, ...extra) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; if (!__h) return { ${STRICT_MODE_ENVELOPE_TAG}: true, miss: true }; const { resolve, isVisible, isDisabled, isFillableControl, isHitUnobscured, waitUntil, viewportOffset } = __h; return __h.run(() => { ${body} }); }`

  const resolveHandleFullDecl =
    `function(spec) { ${RESOLVE_HELPER_SOURCE}\ntry { const els = resolve(document, spec); return els.length === 1 ? els[0] : null; } catch (err) { if (err && err[__strictModeErr] === true) return null; throw err; } }`

  const resolveHandleCachedDecl =
    `function(spec) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; if (!__h) return null; const { resolve, strictErr: __strictModeErr } = __h; try { const els = resolve(document, spec); return els.length === 1 ? els[0] : null; } catch (err) { if (err && err[__strictModeErr] === true) return null; throw err; } }`

  const runHelper = <R>(
    locator: Locator.Locator,
    body: string,
    extraArgs: ReadonlyArray<unknown> = []
  ): Effect.Effect<R, BrowserError.BrowserError> => {
    const spec = getSpec(locator)
    const invoke = (useCache: boolean): Effect.Effect<R, BrowserError.BrowserError> => {
      const contextKey = driver.getContextKey?.()
      return driver.callFunction<unknown>(
        useCache ? buildCachedHelperDecl(body) : buildFullHelperDecl(body),
        [spec, ...extraArgs]
      ).pipe(
        Effect.flatMap((decoded) => {
          if (!useCache) {
            markHelperPrimed(contextKey)
          }
          if (
            typeof decoded === "object" &&
            decoded !== null &&
            STRICT_MODE_ENVELOPE_TAG in decoded &&
            (decoded as { readonly [STRICT_MODE_ENVELOPE_TAG]?: unknown })[STRICT_MODE_ENVELOPE_TAG] === true
          ) {
            const envelope = decoded as
              | { readonly [STRICT_MODE_ENVELOPE_TAG]: true; readonly miss: true }
              | { readonly [STRICT_MODE_ENVELOPE_TAG]: true; readonly ok: true; readonly value: R }
              | {
                readonly [STRICT_MODE_ENVELOPE_TAG]: true
                readonly ok: false
                readonly strictModeCount?: unknown
              }
            if (useCache && "miss" in envelope && envelope.miss === true) {
              helperPrimed = false
              primedContextKey = undefined
              return invoke(false)
            }
            if ("ok" in envelope && envelope.ok === false) {
              return Effect.fail(makeStrictModeError(locator, Number(envelope.strictModeCount ?? 2)))
            }
            if ("value" in envelope) {
              return Effect.succeed(envelope.value)
            }
          }
          return Effect.succeed(decoded as R)
        })
      )
    }
    return checkValid(locator, "resolve").pipe(
      Effect.andThen(driver.ensureOpen),
      Effect.andThen(Effect.suspend(() => invoke(isHelperPrimed())))
    )
  }

  const withStrictHandle = <A>(
    locator: Locator.Locator,
    operation: string,
    use: (handle: Handle) => Effect.Effect<A, BrowserError.BrowserError>
  ): Effect.Effect<A, BrowserError.BrowserError> => {
    const spec = getSpec(locator)
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let acquired: Handle | undefined = undefined
        return yield* restore(
          InternalJs.pollOption(
            Effect.gen(function*() {
              const probe = yield* retryTransient(
                runHelper<{ readonly count: number }>(locator, `return { count: resolve(document, spec).length };`)
              )
              if (probe.count > 1) {
                return yield* makeStrictModeError(locator, probe.count)
              }
              if (probe.count === 1) {
                const handle = yield* Effect.uninterruptible(
                  driver.resolveElementHandle(
                    isHelperPrimed() ? resolveHandleCachedDecl : resolveHandleFullDecl,
                    [spec]
                  ).pipe(
                    Effect.tap((resolved) =>
                      Effect.sync(() => {
                        if (resolved !== undefined) acquired = resolved
                      })
                    ),
                    Effect.catch((error) =>
                      driver.isTransientError(error)
                        ? Effect.succeed(undefined)
                        : Effect.fail(error)
                    )
                  )
                )
                if (handle !== undefined) return Option.some(handle)
              }
              return Option.none<Handle>()
            })
          ).pipe(
            withLocatorTimeout(locator, operation),
            Effect.flatMap(use)
          )
        ).pipe(
          Effect.ensuring(Effect.suspend(() => acquired !== undefined ? acquired.release : Effect.void))
        )
      })
    )
  }

  const waitFor = (
    locator: Locator.Locator,
    state: Locator.WaitState = "visible"
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    InternalJs.pollOption(
      Effect.gen(function*() {
        const status = yield* retryTransient(
          runHelper<{ readonly count: number; readonly visible: boolean }>(
            locator,
            `const [targetState] = extra;
             const probe = () => {
               const els = resolve(document, spec);
               const count = els.length;
               const visible = count === 1 ? isVisible(els[0]) : els.some(isVisible);
               if ((targetState === "attached" || targetState === "visible") && count > 1) return { count, visible };
               const ok = targetState === "attached" ? count === 1
                 : targetState === "detached" ? count === 0
                 : targetState === "visible" ? (count === 1 && visible)
                 : (count === 0 || !visible);
               return ok ? { count, visible } : undefined;
             };
             const res = waitUntil(probe);
             if (res && typeof res.then === "function") {
               return res.then((v) => v ?? { count: targetState === "detached" || targetState === "hidden" ? 1 : 0, visible: targetState === "hidden" });
             }
             return res;`,
            [state]
          )
        )

        if ((state === "attached" || state === "visible") && status.count > 1) {
          return yield* makeStrictModeError(locator, status.count)
        }

        const satisfied = state === "attached"
          ? status.count === 1
          : state === "detached"
          ? status.count === 0
          : state === "visible"
          ? status.count === 1 && status.visible
          : status.count === 0 || !status.visible

        return satisfied ? Option.some(undefined) : Option.none<void>()
      })
    ).pipe(withLocatorTimeout(locator, "waitFor"))

  const waitForStrictReadUntimed = <T>(
    locator: Locator.Locator,
    expr: string,
    extraArgs: ReadonlyArray<unknown> = []
  ): Effect.Effect<T, BrowserError.BrowserError> =>
    InternalJs.pollOption(
      Effect.gen(function*() {
        const result = yield* retryTransient(
          runHelper<{ readonly status: "none" | "multiple" | "ok"; readonly count?: number; readonly value?: T }>(
            locator,
            `const els = resolve(document, spec);
             if (els.length === 0) return { status: "none" };
             if (els.length > 1) return { status: "multiple", count: els.length };
             const el = els[0];
             return { status: "ok", value: (${expr}) };`,
            extraArgs
          )
        )
        if (result.status === "multiple") {
          return yield* makeStrictModeError(locator, result.count ?? 2)
        }
        return result.status === "ok" ? Option.some(result.value as T) : Option.none<T>()
      })
    )

  const waitForStrictRead = <T>(
    locator: Locator.Locator,
    operation: string,
    expr: string,
    extraArgs: ReadonlyArray<unknown> = []
  ): Effect.Effect<T, BrowserError.BrowserError> =>
    waitForStrictReadUntimed<T>(locator, expr, extraArgs).pipe(withLocatorTimeout(locator, operation))

  const waitForActionPointUntimed = (
    locator: Locator.Locator,
    options?: {
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
      readonly requireEnabled?: boolean | undefined
    }
  ): Effect.Effect<Locator.Point, BrowserError.BrowserError> => {
    const force = options?.force === true
    const requireEnabled = options?.requireEnabled === true
    const pos = options?.position
    const toTop = driver.pointerCoordinateSpace !== "frame-viewport"
    return InternalJs.pollOption(
      Effect.gen(function*() {
        const res = yield* retryTransient(
          runHelper<{
            readonly status: "none" | "multiple" | "not-visible" | "disabled" | "obscured" | "ok"
            readonly count?: number
            readonly point?: Locator.Point
            readonly atTop?: boolean
            readonly hopsAboveWindow?: number
          }>(
            locator,
            `const [force, requireEnabled, pos, toTop] = extra;
             const els = resolve(document, spec);
             if (els.length === 0) return { status: "none" };
             if (els.length > 1) return { status: "multiple", count: els.length };
             const el = els[0];
             if (!force && !isVisible(el)) return { status: "not-visible" };
             if (!force && requireEnabled && isDisabled(el)) return { status: "disabled" };
             if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
             if (!force && !isVisible(el)) return { status: "not-visible" };
             const rect = el.getBoundingClientRect();
             if (!force && !(rect.width > 0 && rect.height > 0)) return { status: "not-visible" };
             const localX = pos ? rect.left + pos.x : rect.left + rect.width / 2;
             const localY = pos ? rect.top + pos.y : rect.top + rect.height / 2;
             if (!force && !isHitUnobscured(el, localX, localY)) {
               return { status: "obscured" };
             }
             const off = viewportOffset(el, toTop);
             const x = off.x + localX;
             const y = off.y + localY;
             return { status: "ok", point: { x, y }, atTop: off.atTop, hopsAboveWindow: off.hopsAboveWindow };`,
            [force, requireEnabled, pos ?? null, toTop]
          )
        )
        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2)
        }
        if (res.status === "ok" && res.point !== undefined) {
          if (toTop && res.atTop === false && driver.getFrameViewportOffset !== undefined) {
            const frameOff = yield* driver.getFrameViewportOffset({
              skipParents: res.hopsAboveWindow,
              syncHitTest: true
            })
            return Option.some({
              x: res.point.x + frameOff.x,
              y: res.point.y + frameOff.y
            })
          }
          return Option.some(res.point)
        }
        return Option.none<Locator.Point>()
      })
    )
  }

  const waitForActionPoint = (
    locator: Locator.Locator,
    action: string,
    options?: {
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
      readonly requireEnabled?: boolean | undefined
    }
  ): Effect.Effect<Locator.Point, BrowserError.BrowserError> =>
    waitForActionPointUntimed(locator, options).pipe(withLocatorTimeout(locator, action))

  const count = (locator: Locator.Locator): Effect.Effect<number, BrowserError.BrowserError> =>
    retryTransient(runHelper<number>(locator, `return resolve(document, spec).length;`))

  const all = (locator: Locator.Locator): Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError> =>
    Effect.map(count(locator), (n) => Array.from({ length: n }, (_, index) => nthLocator(locator, index)))

  const isVisible = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    retryTransient(
      runHelper<boolean>(locator, `const els = resolve(document, spec); return els.length > 0 && isVisible(els[0]);`)
    )

  const isHidden = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    Effect.map(isVisible(locator), (v) => !v)

  const isEnabled = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictRead<boolean>(locator, "isEnabled", `!isDisabled(el)`)

  const isDisabled = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictRead<boolean>(locator, "isDisabled", `isDisabled(el)`)

  const isCheckedUntimed = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictReadUntimed<boolean>(
      locator,
      `Boolean(el.checked || el.getAttribute("aria-checked") === "true")`
    )

  const isChecked = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    isCheckedUntimed(locator).pipe(withLocatorTimeout(locator, "isChecked"))

  const readBoundingBoxUntimed = (
    locator: Locator.Locator
  ): Effect.Effect<
    Option.Option<{ readonly box: Locator.BoundingBox; readonly scrollOffset?: Locator.Point | undefined }>,
    BrowserError.BrowserError
  > =>
    Effect.flatMap(
      waitForStrictReadUntimed<
        | (Locator.BoundingBox & {
          readonly atTop?: boolean | undefined
          readonly hopsAboveWindow?: number | undefined
          readonly scrollX?: number | undefined
          readonly scrollY?: number | undefined
        })
        | null
      >(
        locator,
        `(() => { const r = el.getBoundingClientRect(); if (r.width === 0 && r.height === 0) return null; const off = viewportOffset(el, true); return { x: r.x + off.x, y: r.y + off.y, width: r.width, height: r.height, atTop: off.atTop, hopsAboveWindow: off.hopsAboveWindow, scrollX: off.scrollX, scrollY: off.scrollY }; })()`
      ),
      (
        raw
      ): Effect.Effect<
        Option.Option<{ readonly box: Locator.BoundingBox; readonly scrollOffset?: Locator.Point | undefined }>,
        BrowserError.BrowserError
      > => {
        if (raw === null || raw === undefined) return Effect.succeed(Option.none())
        if (raw.atTop === false && driver.getFrameViewportOffset !== undefined) {
          return Effect.map(
            driver.getFrameViewportOffset({ skipParents: raw.hopsAboveWindow }),
            (frameOff) =>
              Option.some({
                box: {
                  x: raw.x + frameOff.x,
                  y: raw.y + frameOff.y,
                  width: raw.width,
                  height: raw.height
                }
              })
          )
        }
        const scrollOffset = raw.scrollX !== undefined && raw.scrollY !== undefined
          ? { x: raw.scrollX, y: raw.scrollY }
          : undefined
        return Effect.succeed(
          Option.some({
            box: { x: raw.x, y: raw.y, width: raw.width, height: raw.height },
            scrollOffset
          })
        )
      }
    )

  const boundingBox = (
    locator: Locator.Locator
  ): Effect.Effect<Option.Option<Locator.BoundingBox>, BrowserError.BrowserError> =>
    readBoundingBoxUntimed(locator).pipe(
      withLocatorTimeout(locator, "boundingBox"),
      Effect.map(Option.map((entry) => entry.box))
    )

  const textContent = (
    locator: Locator.Locator
  ): Effect.Effect<Option.Option<string>, BrowserError.BrowserError> =>
    waitForStrictRead<string | null>(locator, "textContent", `el.textContent`).pipe(Effect.map(Option.fromNullishOr))

  const innerText = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead<string>(locator, "innerText", `el.innerText ?? ""`)

  const innerHTML = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead<string>(locator, "innerHTML", `el.innerHTML`)

  const inputValue = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead<string>(locator, "inputValue", `String(el.value ?? "")`)

  const getAttribute = (
    locator: Locator.Locator,
    name: string
  ): Effect.Effect<Option.Option<string>, BrowserError.BrowserError> =>
    waitForStrictRead<string | null>(locator, "getAttribute", `el.getAttribute(extra[0])`, [name]).pipe(
      Effect.map(Option.fromNullishOr)
    )

  const allTextContents = (
    locator: Locator.Locator
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> =>
    retryTransient(
      runHelper<ReadonlyArray<string>>(locator, `return resolve(document, spec).map((el) => el.textContent ?? "");`)
    )

  const allInnerTexts = (
    locator: Locator.Locator
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> =>
    retryTransient(
      runHelper<ReadonlyArray<string>>(locator, `return resolve(document, spec).map((el) => el.innerText ?? "");`)
    )

  const dispatchClick = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    action: string,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* waitForActionPoint(locator, action, {
      position: options?.position,
      force: options?.force,
      requireEnabled: true
    })
    yield* driver.dispatchClick(point, {
      button: options?.button,
      clickCount: options?.clickCount,
      delay: options?.delay,
      modifiers: options?.modifiers
    })
  })

  const hover = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* waitForActionPoint(locator, "hover", {
      position: options?.position,
      force: options?.force
    })
    yield* driver.dispatchHover(point, { modifiers: options?.modifiers })
  })

  const focusUntimed = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictReadUntimed<void>(locator, `(el.focus && el.focus(), undefined)`)

  const focus = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    focusUntimed(locator).pipe(withLocatorTimeout(locator, "focus"))

  const blur = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictRead<void>(locator, "blur", `(el.blur && el.blur(), undefined)`)

  const fillAction = (
    locator: Locator.Locator,
    action: "fill" | "clear",
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => {
    const raw = InternalEncoding.revealSecret(value)
    const force = options?.force === true
    return InternalJs.pollOption(
      Effect.gen(function*() {
        const res = yield* retryTransient(
          runHelper<{
            readonly status: "none" | "multiple" | "not-visible" | "disabled" | "readonly" | "not-editable" | "ok"
            readonly count?: number
          }>(
            locator,
            `const [val, force] = extra;
             const els = resolve(document, spec);
             if (els.length === 0) return { status: "none" };
             if (els.length > 1) return { status: "multiple", count: els.length };
             const el = els[0];
             if (!force && !isVisible(el)) return { status: "not-visible" };
             if (!force && isDisabled(el)) return { status: "disabled" };
             const tag = (el.tagName || "").toLowerCase();
             const isTextControl = isFillableControl(el);
             if (!isTextControl && !el.isContentEditable) {
               return { status: "not-editable" };
             }
             if (!force && isTextControl && el.readOnly === true) {
               return { status: "readonly" };
             }
             if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
             if (el.focus) el.focus();
             const win = el.ownerDocument && el.ownerDocument.defaultView;
             if (isTextControl) {
               const proto = tag === "textarea"
                 ? win && win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype
                 : win && win.HTMLInputElement && win.HTMLInputElement.prototype;
               const desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
               if (desc && desc.set) {
                 desc.set.call(el, val);
               } else {
                 el.value = val;
               }
             } else {
               el.textContent = val;
             }
             const EventCtor = (win && win.Event) || Event;
             el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
             el.dispatchEvent(new EventCtor("change", { bubbles: true }));
             return { status: "ok" };`,
            [raw, force]
          )
        )
        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2)
        }
        if (res.status === "not-editable") {
          return yield* makeActionabilityError(
            locator,
            action,
            "element is not a fillable input, textarea, or contenteditable element"
          )
        }
        return res.status === "ok" ? Option.some(undefined) : Option.none<void>()
      })
    ).pipe(withLocatorTimeout(locator, action))
  }

  const fill = (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => fillAction(locator, "fill", value, options)

  const clear = (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => fillAction(locator, "clear", "", options)

  const press = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* focusUntimed(locator).pipe(withLocatorTimeout(locator, "press"))
    yield* driver.keyboard.press(key, options)
  })

  const pressSequentially = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* focusUntimed(locator).pipe(withLocatorTimeout(locator, "pressSequentially"))
    yield* driver.keyboard.type(textValue, options)
  })

  const setChecked = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    targetState: boolean,
    action: string,
    options?: { readonly force?: boolean | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* Effect.gen(function*() {
      const checked = yield* isCheckedUntimed(locator)
      if (checked === targetState) return undefined
      return yield* waitForActionPointUntimed(locator, {
        force: options?.force,
        requireEnabled: true
      })
    }).pipe(withLocatorTimeout(locator, action))
    if (point !== undefined) {
      yield* driver.dispatchClick(point)
    }
  })

  const selectOption = (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> => {
    const normalized: ReadonlyArray<{
      readonly value?: string | undefined
      readonly label?: string | undefined
      readonly index?: number | undefined
    }> = typeof values === "string"
      ? [{ value: values }]
      : Array.isArray(values)
      ? values.map((item) => typeof item === "string" ? { value: item } : item)
      : [
        values as {
          readonly value?: string | undefined
          readonly label?: string | undefined
          readonly index?: number | undefined
        }
      ]

    if (
      normalized.some(
        (c) =>
          c === null || typeof c !== "object" ||
          (c.value === undefined && c.label === undefined && c.index === undefined)
      )
    ) {
      return checkValid(locator, "selectOption").pipe(
        Effect.andThen(driver.ensureOpen),
        Effect.andThen(
          Effect.fail(
            makeActionabilityError(
              locator,
              "selectOption",
              "option selector must specify at least one of value, label, or index"
            )
          )
        )
      )
    }

    return InternalJs.pollOption(
      Effect.gen(function*() {
        const res = yield* retryTransient(
          runHelper<{
            readonly status:
              | "none"
              | "multiple"
              | "not-visible"
              | "disabled"
              | "not-select"
              | "option-not-found"
              | "ok"
            readonly count?: number
            readonly selected?: ReadonlyArray<string>
          }>(
            locator,
            `const [criteria] = extra;
             const els = resolve(document, spec);
             if (els.length === 0) return { status: "none" };
             if (els.length > 1) return { status: "multiple", count: els.length };
             const el = els[0];
             if ((el.tagName || "").toLowerCase() !== "select") {
               return { status: "not-select" };
             }
             if (!isVisible(el)) return { status: "not-visible" };
             if (isDisabled(el)) return { status: "disabled" };
             const options = Array.from(el.options || []);
             const matched = [];
             for (const c of criteria) {
               const match = options.find((opt, i) =>
                 (c.value === undefined || opt.value === c.value) &&
                 (c.label === undefined || opt.label === c.label || opt.textContent?.trim() === c.label) &&
                 (c.index === undefined || i === c.index)
               );
               if (!match) return { status: "option-not-found" };
               matched.push(match);
               if (!el.multiple) break;
             }
             if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
             for (const opt of options) opt.selected = false;
             const selected = [];
             for (const match of matched) {
               match.selected = true;
               selected.push(match.value);
             }
             const win = el.ownerDocument && el.ownerDocument.defaultView;
             const EventCtor = (win && win.Event) || Event;
             el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
             el.dispatchEvent(new EventCtor("change", { bubbles: true }));
             return { status: "ok", selected };`,
            [normalized]
          )
        )

        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2)
        }
        if (res.status === "not-select") {
          return yield* makeActionabilityError(locator, "selectOption", "element is not a <select>")
        }
        return res.status === "ok"
          ? Option.some(res.selected ?? [])
          : Option.none<ReadonlyArray<string>>()
      })
    ).pipe(withLocatorTimeout(locator, "selectOption"))
  }

  const setInputFiles = (
    locator: Locator.Locator,
    files: Locator.FileInput
  ): Effect.Effect<void, BrowserError.BrowserError> => {
    const label = getDescription(locator)
    return Effect.flatMap(
      InternalFiles.normalizeFileInput(files, locator.selector, "setInputFiles", label),
      (normalized) =>
        withStrictHandle(locator, "setInputFiles", (handle) => {
          if (normalized._tag === "Paths") {
            return handle.evaluate(InternalFiles.validateFileInputElement, [normalized.paths.length]).pipe(
              Effect.flatMap((result) =>
                InternalFiles.interpretInjectResult(result, locator.selector, "setInputFiles", label)
              ),
              Effect.andThen(handle.setInputFiles(normalized.paths))
            )
          }
          const serialized = InternalFiles.serializeFilePayloads(normalized.payloads)
          return handle.evaluate(InternalFiles.injectFilePayloadsOnElement, [serialized]).pipe(
            Effect.flatMap((result) =>
              InternalFiles.interpretInjectResult(result, locator.selector, "setInputFiles", label)
            )
          )
        })
    )
  }

  const scrollIntoViewIfNeededUntimed = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictReadUntimed<void>(
      locator,
      `(el.scrollIntoView && el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }), undefined)`
    )

  const scrollIntoViewIfNeeded = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    scrollIntoViewIfNeededUntimed(locator).pipe(withLocatorTimeout(locator, "scrollIntoViewIfNeeded"))

  const screenshot = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ): Effect.fn.Return<Uint8Array, BrowserError.BrowserError> {
    const resolved = yield* Effect.gen(function*() {
      yield* scrollIntoViewIfNeededUntimed(locator)
      return yield* readBoundingBoxUntimed(locator)
    }).pipe(withLocatorTimeout(locator, "screenshot"))
    if (Option.isNone(resolved)) {
      return yield* makeActionabilityError(locator, "screenshot", "element has zero bounding box")
    }
    return yield* driver.captureScreenshot({
      format: options?.format,
      quality: options?.quality,
      clip: resolved.value.box,
      clipScrollOffset: resolved.value.scrollOffset,
      omitBackground: options?.omitBackground
    })
  })

  const evaluateElement = <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    withStrictHandle(locator, "evaluateElement", (handle) => handle.evaluate(fn, args))

  const evaluateElementSchema = <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (element: Element, ...args: Args) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]> =>
    Effect.flatMap(evaluateElement(locator, fn, ...args), InternalJs.decodeWithJsonSchema(schema))

  const evaluateAll = <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    retryTransient(
      runHelper<Awaited<R>>(
        locator,
        `const els = resolve(document, spec); ${InternalJs.BUNDLER_NAME_GUARD} return (${fn.toString()})(els, ...extra);`,
        args
      )
    )

  const evaluateAllSchema = <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]> =>
    Effect.flatMap(evaluateAll(locator, fn, ...args), InternalJs.decodeWithJsonSchema(schema))

  return {
    withStrictHandle,
    waitFor,
    count,
    all,
    isVisible,
    isHidden,
    isEnabled,
    isDisabled,
    isChecked,
    boundingBox,
    textContent,
    innerText,
    innerHTML,
    inputValue,
    getAttribute,
    allTextContents,
    allInnerTexts,
    click: (locator, options) => dispatchClick(locator, "click", options),
    dblclick: (locator, options) => dispatchClick(locator, "dblclick", { ...options, clickCount: 2 }),
    hover,
    focus,
    blur,
    fill,
    clear,
    press,
    pressSequentially,
    check: (locator, options) => setChecked(locator, true, "check", options),
    uncheck: (locator, options) => setChecked(locator, false, "uncheck", options),
    selectOption,
    setInputFiles,
    scrollIntoViewIfNeeded,
    screenshot,
    evaluateElement,
    evaluateElementSchema,
    evaluateAll,
    evaluateAllSchema
  }
}

/** @internal */
export type ChildFrameProbe<Id> =
  | { readonly _tag: "Found"; readonly id: Id }
  | { readonly _tag: "NotFrame"; readonly tagName: string }
  | { readonly _tag: "Retry" }

/** @internal */
export const makeResolveChildFrame = <Handle extends ElementHandle, Id, F>(options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly withStrictHandle: FrameLocatorOps<Handle>["withStrictHandle"]
  readonly probeHandle: (handle: Handle) => Effect.Effect<ChildFrameProbe<Id>, BrowserError.BrowserError>
  readonly resolveById: (id: Id) => Effect.Effect<F, BrowserError.BrowserError>
}) =>
(iframeLocator: Locator.Locator): Effect.Effect<F, BrowserError.BrowserError> => {
  const label = getDescription(iframeLocator)
  return options.ensureOpen.pipe(
    Effect.andThen(
      InternalJs.pollOption(
        options.withStrictHandle(
          iframeLocator,
          "resolveChildFrame",
          (handle) =>
            options.probeHandle(handle).pipe(
              Effect.flatMap((probe) => {
                if (probe._tag === "Found") return Effect.succeed(Option.some(probe.id))
                if (probe._tag === "Retry") return Effect.succeed(Option.none<Id>())
                const detail = `element <${probe.tagName}> is not an <iframe> or <frame>`
                return Effect.fail(
                  InternalErrors.fromReason(
                    new BrowserError.ActionabilityError({
                      selector: iframeLocator.selector,
                      action: "resolveChildFrame",
                      description: label !== undefined ? `[${label}] ${detail}` : detail
                    })
                  )
                )
              }),
              Effect.catch((error) =>
                InternalErrors.isTransientEvaluationError(error)
                  ? Effect.succeed(Option.none<Id>())
                  : Effect.fail(error)
              )
            )
        )
      ).pipe(InternalErrors.withDefaultTimeout("resolveChildFrame", iframeLocator.selector, options.defaultTimeout))
    ),
    Effect.flatMap(options.resolveById)
  )
}
