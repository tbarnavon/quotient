export const basic = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const tables = "urn:quotient:tables:1";
export const charts = "urn:quotient:charts:1";
export const icons = [
  ..."accountCircle add arrowBack arrowForward attachFile calendarToday call camera check close delete download edit event error fastForward favorite favoriteOff folder help home info locationOn lock lockOpen mail menu moreVert moreHoriz notificationsOff notifications pause payment person phone photo play print refresh rewind search send settings share shoppingCart skipNext skipPrevious star starHalf starOff stop upload visibility visibilityOff volumeDown volumeMute volumeOff volumeUp warning".split(
    " ",
  ),
];
type Binding = { "@path": string };
export type Value = string | string[] | number | boolean;
export type Values = Record<string, Value>;
type Condition =
  | { "@call": "required" | "email"; args: { value: Binding } }
  | { "@call": "length" | "numeric"; args: { value: Binding; min?: number; max?: number } }
  | { "@call": "and" | "or"; args: { values: Condition[] } }
  | { "@call": "not"; args: { value: Condition } };
type Checks = { "@checks"?: { condition: Condition; message?: string }[] };
export type Align = "start" | "center" | "end" | "stretch";
export type Justify = Align | "spaceBetween" | "spaceAround" | "spaceEvenly";
export type ChartType = "bar" | "line" | "area" | "pie" | "donut";
type Node =
  | { component: "Column" | "Row"; children: string[]; justify?: Justify; align?: Align }
  | {
      component: "List";
      children: string[];
      direction?: "vertical" | "horizontal";
      align?: Align;
    }
  | { component: "Card"; child: string }
  | { component: "Tabs"; tabs: { title: string; child: string }[] }
  | { component: "Modal"; trigger: string; content: string }
  | { component: "Divider"; axis?: "horizontal" | "vertical" }
  | { component: "Text"; text: string | Binding; variant?: "body" | "caption" }
  | { component: "Icon"; name: string }
  | {
      component: "Image";
      url: string;
      description?: string;
      fit?: "contain" | "cover" | "fill" | "none" | "scaleDown";
      variant?: "icon" | "avatar" | "smallFeature" | "mediumFeature" | "largeFeature" | "header";
    }
  | { component: "Video" | "AudioPlayer"; url: string; description?: string }
  | { component: "Table"; "@catalogId": string; columns: string[]; rows: string[][] }
  | {
      component: "Chart";
      "@catalogId": string;
      type: ChartType;
      title?: string;
      unit?: string;
      labels: string[];
      series: { name: string; values: number[] }[];
    }
  | ({
      component: "Button";
      child: string;
      variant?: "default" | "primary" | "borderless";
      action: { event: { name: string } };
    } & Checks)
  | ({
      component: "TextField";
      label: string;
      value: Binding;
      placeholder?: string;
      variant?: "shortText" | "longText" | "number";
    } & Checks)
  | ({ component: "CheckBox"; label: string; value: Binding } & Checks)
  | ({
      component: "Slider";
      label: string;
      value: Binding;
      min?: number;
      max: number;
      steps?: number;
    } & Checks)
  | ({
      component: "DateTimeInput";
      label: string;
      value: Binding;
      enableDate?: boolean;
      enableTime?: boolean;
      min?: string;
      max?: string;
    } & Checks)
  | ({
      component: "ChoicePicker";
      label: string;
      value: Binding;
      variant?: "mutuallyExclusive" | "multipleSelection";
      displayStyle?: "checkbox" | "chips";
      filterable?: boolean;
      options: { label: string; value: string }[];
    } & Checks);
export type Component = Node & { id: string; weight?: number };
export type Of<K extends Node["component"]> = Component & { component: K };
function check(ok: unknown, hint: string): asserts ok {
  if (!ok) throw new Error(hint);
}
function object(v: unknown, keys: string, optional = ""): asserts v is Record<string, unknown> {
  const required = keys.split(" ");
  const extra = optional.split(" ");
  check(
    v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      required.every((k) => Object.hasOwn(v, k)) &&
      Object.keys(v).every((k) => required.includes(k) || (k !== "" && extra.includes(k))),
    "Expected only " + keys + (optional ? " and optional " + optional : ""),
  );
}
function oneOf(v: unknown, name: string, allowed: string) {
  check(
    v === undefined || (typeof v === "string" && allowed.split(" ").includes(v)),
    name + " must be one of " + allowed,
  );
}
function optionalText(v: unknown) {
  if (v !== undefined) literal(v);
}
function number(v: unknown): asserts v is number {
  check(typeof v === "number" && Math.abs(v) <= 1e15, "Use plain numbers");
}
/** Only shown and opened on an explicit press, so an agent cannot make a client call a server. */
function link(v: unknown) {
  let ok = false;
  if (typeof v === "string" && v.length <= 2048 && !/[<>\s`\\]/.test(v)) {
    try {
      const url = new URL(v);
      ok = url.protocol === "https:" && !url.username && !url.password;
    } catch {
      /* Reported below. */
    }
  }
  check(ok, "Use a full https url");
}
/** Dates are YYYY-MM-DD, times HH:MM, and both together YYYY-MM-DDTHH:MM. */
export function isMoment(v: unknown, date: boolean, time: boolean): v is string {
  if (typeof v !== "string") return false;
  const match = /^(\d{4}-\d\d-\d\d)?(T)?(?:([01]\d|2[0-3]):[0-5]\d)?$/.exec(v);
  if (!match || !!match[1] !== date || !!match[3] !== time || !!match[2] !== (date && time))
    return false;
  if (!date) return true;
  const day = new Date(match[1] + "T00:00:00Z");
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(match[1]!);
}
function literal(v: unknown): asserts v is string {
  check(
    typeof v === "string" && v.length <= 512 && !/[<>\x00-\x1f`]|\$\{/.test(v),
    "Use plain text up to 512 characters",
  );
}
function id(v: unknown): asserts v is string {
  check(
    typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(v) && !(v in Object.prototype),
    "Use short identifiers starting with a letter",
  );
}
function list(v: unknown, max: number): asserts v is unknown[] {
  check(Array.isArray(v) && v.length > 0 && v.length <= max, "Expected 1–" + max + " entries");
}
export function key(binding: Binding) {
  return binding["@path"].slice(1);
}
export function parseSurface(json: string) {
  check(json.length <= 16384, "Limit surface to 16384 characters");
  let msg: unknown;
  try {
    msg = JSON.parse(json);
  } catch {
    throw new Error("Send valid JSON");
  }
  object(msg, "version createSurface");
  check(msg.version === "1.0", "Use version 1.0");
  const s = msg.createSurface;
  object(s, "surfaceId catalogId components", "dataModel");
  id(s.surfaceId);
  check(s.catalogId === basic, "Use catalogId " + basic);
  list(s.components, 100);
  const nodes = new Map<string, Component>();
  const initial: Values = {};
  const data = s.dataModel === undefined ? {} : s.dataModel;
  check(data && typeof data === "object" && !Array.isArray(data), "Use flat dataModel");
  function binding(v: unknown) {
    object(v, "@path");
    const path = v["@path"];
    check(typeof path === "string" && path.startsWith("/"), "Use @path /field");
    id(path.slice(1));
    return path.slice(1);
  }
  const paths: string[] = [];
  function condition(v: unknown, depth = 1): asserts v is Condition {
    object(v, "@call args");
    check(depth <= 4, "Nest conditions at most 4 deep");
    const call = v["@call"];
    if (call === "and" || call === "or") {
      object(v.args, "values");
      list(v.args.values, 8);
      for (const c of v.args.values) condition(c, depth + 1);
    } else if (call === "not") {
      object(v.args, "value");
      condition(v.args.value, depth + 1);
    } else {
      check(
        call === "required" || call === "email" || call === "length" || call === "numeric",
        "Checks can call required, email, length, numeric, and, or, not",
      );
      const range = call === "length" || call === "numeric";
      object(v.args, "value", range ? "min max" : "");
      paths.push(binding(v.args.value));
      if (range) {
        check(v.args.min !== undefined || v.args.max !== undefined, "Give min or max");
        if (v.args.min !== undefined) number(v.args.min);
        if (v.args.max !== undefined) number(v.args.max);
      }
    }
  }
  function checks(v: unknown) {
    if (v === undefined) return;
    list(v, 8);
    for (const rule of v) {
      object(rule, "condition", "message");
      optionalText(rule.message);
      condition(rule.condition);
    }
  }
  /** Registers the path an input owns and returns its starting value. */
  function own(n: Record<string, unknown>, fallback: Value) {
    literal(n.label);
    checks(n["@checks"]);
    const k = binding(n.value);
    check(!Object.hasOwn(initial, k), "Use one input per path");
    initial[k] = Object.hasOwn(data as object, k) ? (data as Values)[k]! : fallback;
    return initial[k];
  }
  for (const raw of s.components) {
    const n = raw as Record<string, unknown>;
    check(
      n && typeof n === "object" && "component" in n && "id" in n,
      "Each component needs component and id",
    );
    id(n.id);
    check(!nodes.has(n.id), "Duplicate id " + n.id);
    if (n.weight !== undefined)
      check(
        typeof n.weight === "number" && n.weight > 0 && n.weight <= 100,
        "weight must be above 0 and at most 100",
      );
    switch (n.component) {
      case "Column":
      case "Row":
        object(n, "id component children", "weight justify align");
        list(n.children, 64);
        oneOf(n.justify, "justify", "start center end stretch spaceBetween spaceAround spaceEvenly");
        oneOf(n.align, "align", "start center end stretch");
        break;
      case "List":
        object(n, "id component children", "weight direction align");
        list(n.children, 64);
        oneOf(n.direction, "direction", "vertical horizontal");
        oneOf(n.align, "align", "start center end stretch");
        break;
      case "Card":
        object(n, "id component child", "weight");
        break;
      case "Tabs":
        object(n, "id component tabs", "weight");
        list(n.tabs, 8);
        for (const tab of n.tabs) {
          object(tab, "title child");
          literal(tab.title);
        }
        break;
      case "Modal":
        object(n, "id component trigger content", "weight");
        break;
      case "Divider":
        object(n, "id component", "weight axis");
        oneOf(n.axis, "axis", "horizontal vertical");
        break;
      case "Text":
        object(n, "id component text", "weight variant");
        oneOf(n.variant, "variant", "body caption");
        if (typeof n.text === "string") literal(n.text);
        else binding(n.text);
        break;
      case "Icon":
        object(n, "id component name", "weight");
        check(icons.includes(n.name as string), "Use a basic catalog icon name");
        break;
      case "Image":
        object(n, "id component url", "weight description fit variant");
        link(n.url);
        optionalText(n.description);
        oneOf(n.fit, "fit", "contain cover fill none scaleDown");
        oneOf(n.variant, "variant", "icon avatar smallFeature mediumFeature largeFeature header");
        break;
      case "Video":
      case "AudioPlayer":
        object(n, "id component url", "weight description");
        link(n.url);
        optionalText(n.description);
        break;
      case "Button":
        object(n, "id component child action", "weight variant @checks");
        oneOf(n.variant, "variant", "default primary borderless");
        object(n.action, "event");
        object(n.action.event, "name");
        id(n.action.event.name);
        checks(n["@checks"]);
        break;
      case "TextField":
        object(n, "id component label value", "weight placeholder variant @checks");
        check(n.variant !== "obscured", "Never ask for secrets");
        oneOf(n.variant, "variant", "shortText longText number");
        optionalText(n.placeholder);
        literal(own(n, ""));
        break;
      case "CheckBox":
        object(n, "id component label value", "weight @checks");
        check(typeof own(n, false) === "boolean", "Bind CheckBox to true or false");
        break;
      case "Slider": {
        object(n, "id component label value max", "weight min steps @checks");
        const min = n.min === undefined ? 0 : n.min;
        number(min);
        number(n.max);
        check(n.max > min, "Slider max must be above min");
        check(
          n.steps === undefined ||
            (Number.isInteger(n.steps) && (n.steps as number) >= 1 && (n.steps as number) <= 1000),
          "steps must be an integer from 1 to 1000",
        );
        const val = own(n, min);
        number(val);
        check(val >= min && val <= n.max, "Start Slider between min and max");
        break;
      }
      case "DateTimeInput": {
        object(n, "id component label value", "weight enableDate enableTime min max @checks");
        for (const flag of [n.enableDate, n.enableTime])
          check(flag === undefined || typeof flag === "boolean", "Use true or false");
        const date = n.enableDate === true;
        const time = n.enableTime === true;
        check(date || time, "Set enableDate, enableTime or both to true");
        const hint =
          "Write DateTimeInput values as " +
          (date ? "YYYY-MM-DD" : "") +
          (date && time ? "T" : "") +
          (time ? "HH:MM" : "");
        check(n.min === undefined || isMoment(n.min, date, time), hint);
        check(n.max === undefined || isMoment(n.max, date, time), hint);
        const val = own(n, "");
        check(val === "" || isMoment(val, date, time), hint);
        check(
          val === "" ||
            (!(typeof n.min === "string" && val < n.min) &&
              !(typeof n.max === "string" && val > n.max)),
          "Start DateTimeInput between min and max",
        );
        break;
      }
      case "ChoicePicker": {
        object(
          n,
          "id component label value options",
          "weight variant displayStyle filterable @checks",
        );
        oneOf(n.variant, "variant", "multipleSelection mutuallyExclusive");
        oneOf(n.displayStyle, "displayStyle", "checkbox chips");
        check(
          n.filterable === undefined || typeof n.filterable === "boolean",
          "filterable must be true or false",
        );
        list(n.options, 32);
        const options = new Set<string>();
        for (const o of n.options) {
          object(o, "label value");
          literal(o.label);
          literal(o.value);
          check(!options.has(o.value), "Duplicate option");
          options.add(o.value);
        }
        const val = own(n, []);
        check(
          Array.isArray(val) &&
            val.every((x) => options.has(x)) &&
            new Set(val).size === val.length &&
            (n.variant === "multipleSelection" || val.length <= 1),
          "Bind choice to array of option values",
        );
        break;
      }
      case "Chart": {
        object(n, "id component @catalogId type labels series", "weight title unit");
        check(n["@catalogId"] === charts, "Chart @catalogId must be " + charts);
        oneOf(n.type, "type", "bar line area pie donut");
        optionalText(n.title);
        optionalText(n.unit);
        const round = n.type === "pie" || n.type === "donut";
        list(n.labels, round ? 8 : 60);
        n.labels.forEach(literal);
        list(n.series, round ? 1 : 6);
        for (const one of n.series) {
          object(one, "name values");
          literal(one.name);
          list(one.values, 60);
          check(one.values.length === n.labels.length, "Give one value per label");
          one.values.forEach(number);
          if (round)
            check(
              (one.values as number[]).every((x) => x >= 0) &&
                (one.values as number[]).some((x) => x > 0),
              "Pie values must be positive",
            );
        }
        break;
      }
      case "Table": {
        object(n, "id component @catalogId columns rows", "weight");
        check(n["@catalogId"] === tables, "Table @catalogId must be " + tables);
        list(n.columns, 8);
        n.columns.forEach(literal);
        list(n.rows, 50);
        for (const row of n.rows) {
          list(row, 8);
          check(row.length === n.columns.length, "Match column count");
          row.forEach(literal);
        }
        break;
      }
      default:
        throw new Error(
          "Use Column, Row, List, Card, Tabs, Modal, Divider, Text, Icon, Image, Video, AudioPlayer, Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput, Table or Chart",
        );
    }
    nodes.set(n.id, n as Component);
  }
  check(
    Object.keys(data).every((k) => Object.hasOwn(initial, k)),
    "Only initialize input paths",
  );
  check(
    paths.every((k) => Object.hasOwn(initial, k)),
    "Checks can only read input paths",
  );
  const seen = new Set<string>();
  function visit(ref: unknown, depth: number) {
    id(ref);
    const node = nodes.get(ref);
    check(
      node && !seen.has(ref) && depth <= 8,
      "Use a tree rooted at root, depth <=8, unique child IDs",
    );
    seen.add(ref);
    if (node.component === "Button")
      check(nodes.get(node.child)?.component === "Text", "Button child must be Text");
    if (node.component === "Modal") {
      const trigger = nodes.get(node.trigger)?.component;
      check(trigger === "Text" || trigger === "Button", "Modal trigger must be Text or Button");
    }
    childIds(node).forEach((c) => visit(c, depth + 1));
    if (node.component === "Text" && typeof node.text !== "string")
      check(
        ["string", "number"].includes(typeof initial[key(node.text)]),
        "Bind Text to a text, date or number input",
      );
  }
  visit("root", 1);
  check(seen.size === nodes.size, "Remove disconnected components");
  return { nodes, initial, surfaceId: s.surfaceId };
}
/** The components drawn inside this one, in order. */
export function childIds(node: Component): string[] {
  switch (node.component) {
    case "Column":
    case "Row":
    case "List":
      return node.children;
    case "Card":
    case "Button":
      return [node.child];
    case "Tabs":
      return node.tabs.map((tab) => tab.child);
    case "Modal":
      return [node.trigger, node.content];
    default:
      return [];
  }
}
export type Surface = ReturnType<typeof parseSurface>;
export function reply(
  surface: Surface,
  button: Component & { component: "Button" },
  values: Values,
) {
  return (
    "User submitted an agent-generated form (data only): " +
    JSON.stringify({
      version: "1.0",
      action: {
        name: button.action.event.name,
        surfaceId: surface.surfaceId,
        sourceComponentId: button.id,
        timestamp: new Date().toISOString(),
        context: values,
      },
    })
  );
}
export function splitSurfaces(text: string) {
  const parts: (string | Surface)[] = [];
  let start = 0;
  for (const match of text.matchAll(/^```a2ui\n([^\n]+)\n```$/gm)) {
    if (parts.length >= 16) break;
    try {
      const surface = parseSurface(match[1]!);
      parts.push(text.slice(start, match.index), surface);
      start = match.index! + match[0].length;
    } catch {
      /* Leave invalid blocks as ordinary fenced code. */
    }
  }
  parts.push(text.slice(start));
  return parts;
}

export function choose(current: string[], value: string, multiple: boolean) {
  if (!multiple) return [value];
  return current.includes(value) ? current.filter((x) => x !== value) : [...current, value];
}
export function display(node: Component, values: Values) {
  if (node.component !== "Text") return "";
  return typeof node.text === "string" ? node.text : String(values[key(node.text)]);
}
export function submission() {
  let locked = false;
  return async (send: () => Promise<unknown>) => {
    if (locked) return false;
    locked = true;
    try {
      if ((await send()) === null) throw new Error("Unavailable");
      return true;
    } catch (error) {
      locked = false;
      throw error;
    }
  };
}
/** The text that opens a form, which the clients draw as its title. */
export function titleId(surface: Surface): string | undefined {
  let node = surface.nodes.get("root");
  while (node && (node.component === "Card" || node.component === "Column"))
    node = surface.nodes.get(node.component === "Card" ? node.child : node.children[0]!);
  return node?.component === "Text" && node.id !== "root" ? node.id : undefined;
}
/** Whether the surface asks for anything, rather than only showing something. */
export function interactive(surface: Surface) {
  const triggers = new Set(
    [...surface.nodes.values()].map((n) => (n.component === "Modal" ? n.trigger : "")),
  );
  return [...surface.nodes.values()].some(
    (n) => "value" in n || (n.component === "Button" && !triggers.has(n.id)),
  );
}
/** A button without a variant is the main one, unless another button claims that. */
export function buttonVariant(surface: Surface, node: Of<"Button">) {
  if (node.variant) return node.variant;
  const claimed = [...surface.nodes.values()].some(
    (n) => n.component === "Button" && n.variant === "primary",
  );
  return claimed ? "default" : "primary";
}
/** What a modal's trigger says; pressing it opens the modal and sends nothing. */
export function triggerLabel(surface: Surface, node: Of<"Modal">, values: Values) {
  const trigger = surface.nodes.get(node.trigger)!;
  return display(
    trigger.component === "Button" ? surface.nodes.get(trigger.child)! : trigger,
    values,
  );
}
export function sliderStep(node: Of<"Slider">) {
  const min = node.min ?? 0;
  const range = node.max - min;
  if (node.steps) return range / node.steps;
  return Number.isInteger(min) && Number.isInteger(range) && range >= 5 ? 1 : range / 100;
}
/** Removes the binary noise that adding steps leaves, such as 0.30000000000000004. */
export function tidy(value: number) {
  return Number(value.toPrecision(12));
}
function holds(rule: Condition, values: Values): boolean {
  switch (rule["@call"]) {
    case "and":
      return rule.args.values.every((c) => holds(c, values));
    case "or":
      return rule.args.values.some((c) => holds(c, values));
    case "not":
      return !holds(rule.args.value, values);
  }
  const value = values[key(rule.args.value)]!;
  const empty = typeof value === "string" ? value.trim() === "" : value === false;
  if (rule["@call"] === "required") return !empty && !(Array.isArray(value) && !value.length);
  // An answer left empty is only wrong when it is required.
  if (value === "") return true;
  if (rule["@call"] === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value));
  const size =
    rule["@call"] === "numeric"
      ? Number(value)
      : Array.isArray(value)
        ? value.length
        : String(value).length;
  const { min = -Infinity, max = Infinity } = rule.args as { min?: number; max?: number };
  return size >= min && size <= max;
}
/** The first rule this component breaks. Its message is optional. */
export function problem(node: Component, values: Values): { message?: string } | undefined {
  if (!("@checks" in node)) return undefined;
  const rule = node["@checks"]?.find((r) => !holds(r.condition, values));
  return rule && (rule.message === undefined ? {} : { message: rule.message });
}
/** Why a button cannot send yet: its own rules, then those of every input. */
export function blocked(surface: Surface, button: Of<"Button">, values: Values) {
  const own = problem(button, values);
  if (own) return own;
  for (const node of surface.nodes.values()) {
    const found = "value" in node && problem(node, values);
    if (found) return found;
  }
  return undefined;
}
