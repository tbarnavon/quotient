export const basic = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const tables = "urn:quotient:tables:1";
type Binding = { "@path": string };
export type Values = Record<string, string | string[]>;
type Node =
  | { component: "Column" | "Row"; children: string[] }
  | { component: "Card"; child: string }
  | { component: "Text"; text: string | Binding }
  | { component: "TextField"; label: string; value: Binding }
  | { component: "Table"; "@catalogId": string; columns: string[]; rows: string[][] }
  | { component: "Button"; child: string; action: { event: { name: string } } }
  | {
      component: "ChoicePicker";
      label: string;
      value: Binding;
      variant: string;
      options: { label: string; value: string }[];
    };
export type Component = Node & { id: string };
function check(ok: unknown, hint: string): asserts ok {
  if (!ok) throw new Error(hint);
}
function object(v: unknown, keys: string, optional = ""): asserts v is Record<string, unknown> {
  const required = keys.split(" ");
  check(
    v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      required.every((k) => Object.hasOwn(v, k)) &&
      Object.keys(v).every((k) => required.includes(k) || (optional && k === optional)),
    "Expected only " + keys + (optional ? " and optional " + optional : ""),
  );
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
  list(s.components, 64);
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
  for (const raw of s.components) {
    const n = raw as Record<string, unknown>;
    check(
      n && typeof n === "object" && "component" in n && "id" in n,
      "Each component needs component and id",
    );
    id(n.id);
    check(!nodes.has(n.id), "Duplicate id " + n.id);
    switch (n.component) {
      case "Column":
      case "Row":
        object(n, "id component children");
        list(n.children, 64);
        break;
      case "Card":
        object(n, "id component child");
        break;
      case "Text":
        object(n, "id component text");
        if (typeof n.text === "string") literal(n.text);
        else binding(n.text);
        break;
      case "Button":
        object(n, "id component child action");
        object(n.action, "event");
        object(n.action.event, "name");
        id(n.action.event.name);
        break;
      case "TextField":
      case "ChoicePicker": {
        const choice = n.component === "ChoicePicker";
        object(n, "id component label value" + (choice ? " options variant" : ""));
        literal(n.label);
        const k = binding(n.value);
        check(!Object.hasOwn(initial, k), "Use one input per path");
        const val = Object.hasOwn(data, k) ? (data as Values)[k] : choice ? [] : "";
        if (!choice) {
          literal(val);
          initial[k] = val;
          break;
        }
        check(
          n.variant === "multipleSelection" || n.variant === "mutuallyExclusive",
          "Use multipleSelection or mutuallyExclusive",
        );
        list(n.options, 32);
        const options = new Set<string>();
        for (const o of n.options) {
          object(o, "label value");
          literal(o.label);
          id(o.value);
          check(!options.has(o.value), "Duplicate option");
          options.add(o.value);
        }
        check(
          Array.isArray(val) &&
            val.every((x) => options.has(x)) &&
            new Set(val).size === val.length &&
            (n.variant === "multipleSelection" || val.length <= 1),
          "Bind choice to array of option values",
        );
        initial[k] = val;
        break;
      }
      case "Table": {
        object(n, "id component @catalogId columns rows");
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
        throw new Error("Use Column, Row, Card, Text, TextField, ChoicePicker, Button or Table");
    }
    nodes.set(n.id, n as Component);
  }
  check(
    Object.keys(data).every((k) => Object.hasOwn(initial, k)),
    "Only initialize input paths",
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
    if ("children" in node) node.children.forEach((c) => visit(c, depth + 1));
    if ("child" in node) {
      if (node.component === "Button")
        check(nodes.get(node.child)?.component === "Text", "Button child must be Text");
      visit(node.child, depth + 1);
    }
    if (node.component === "Text" && typeof node.text !== "string")
      check(typeof initial[key(node.text)] === "string", "Bind Text to a string field");
  }
  visit("root", 1);
  check(seen.size === nodes.size, "Remove disconnected components");
  return { nodes, initial, surfaceId: s.surfaceId };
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
