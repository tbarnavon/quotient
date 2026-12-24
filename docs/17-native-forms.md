# Native forms in chat

[Index](../README.md) · [A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/)

The orchestrator's `show_ui` tool takes a `json` string containing one complete
`createSurface` message. For example, serialize this object as the argument.

```json
{
  "version": "1.0",
  "createSurface": {
    "surfaceId": "contact",
    "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    "components": [
      {"id":"root","component":"Column","children":["name","send"]},
      {"id":"name","component":"TextField","label":"Name","value":{"@path":"/name"}},
      {"id":"send","component":"Button","child":"caption","action":{"event":{"name":"submit"}}},
      {"id":"caption","component":"Text","text":"Send"}
    ]
  }
}
```

- Use a tree rooted at `root`. Row and Column take child IDs in `children`.
  Card takes one `child`. A Button's child must be Text. Text accepts a literal
  or a binding to a TextField. Each input owns one top-level path.
- Every input needs a label and a bound value. Optional flat `dataModel` entries
  set starting values.

| Component | Keys beyond `id` | Value |
|---|---|---|
| Row, Column | `children`, `justify`, `align` | |
| List | `children`, `direction`, `align` | |
| Card | `child` | |
| Tabs | `tabs` of `{title,child}` | |
| Modal | `trigger` (Text or Button), `content` | |
| Divider | `axis` | |
| Text | `text`, `variant` `body` or `caption` | |
| Icon | `name` from the basic catalog | |
| Image | `url`, `description`, `fit`, `variant` | |
| Video, AudioPlayer | `url`, `description` | |
| Button | `child` (Text), `action`, `variant` | |
| TextField | `variant` `shortText`, `longText` or `number`, `placeholder` | string |
| CheckBox | | boolean |
| ChoicePicker | `options`, `variant`, `displayStyle`, `filterable` | array of option values |
| Slider | `max`, `min`, `steps` | number |
| DateTimeInput | `enableDate`, `enableTime`, `min`, `max` | `YYYY-MM-DD`, `HH:MM` or both joined by `T` |

- Any component accepts `weight`, its share of a Row.
- Inputs and buttons accept `@checks`: rules with a `condition` and an optional
  `message`. Conditions call `required`, `email`, `length`, `numeric`, `and`, `or`
  or `not`. A button stays disabled until its own rules and those of every input
  hold. `regex` is refused, since a crafted pattern can freeze the client.
- Two components come from Quotient's own catalogs and need their `@catalogId`.
  Catalog IDs are never fetched.
  - `urn:quotient:tables:1`: Table, with `columns` as header strings and `rows`
    as equally wide arrays of strings.
  - `urn:quotient:charts:1`: Chart, with `type` `bar`, `line`, `area`, `pie` or
    `donut`, `labels`, `series` of `{name,values}` with one number per label, and
    optional `title` and `unit`. Pies take one series without negative values.

## Updating a surface

`show_ui` also takes the A2UI `updateComponents` and `updateDataModel` messages for
a surface shown earlier in the chat, in any turn. The surface changes where it
stands instead of appearing again.

```json
{"version":"1.0","updateComponents":{"surfaceId":"contact","components":[
  {"id":"root","component":"Text","text":"Thanks, saved."}]}}
```

- `updateComponents` replaces or adds components by `id`. Components that nothing
  refers to any more are dropped.
- `updateDataModel` sets one starting value with `path` `/field`, removes it with
  `null`, or replaces all of them without a `path`.
- The core merges the message into the newest version, checks the whole result and
  stores that in an `a2ui-update` fence. A reload therefore shows the latest state,
  and an update whose original is on an unloaded page is drawn on its own.
- What the user entered stays while its input exists and accepts it. A new starting
  value replaces only untouched inputs.
- A form already sent opens again only when an input, a button or a starting value
  changed. Progress updates leave it submitted.
- A second `createSurface` with the same `surfaceId` shows a separate surface, which
  later updates then change.

Not supported: `deleteSurface`, children generated from a data list,
function calls outside `@checks`, custom SVG icons and `obscured` fields.

## Limits and safety

Allow 16,384 UTF-16 units per message, 100 components, eight levels, eight tabs,
32 options, and tables of 50 rows and eight columns. Charts take six series of 60
points; pies take eight slices. Use ASCII identifiers starting with a letter,
then letters, digits or underscores, at most 48 characters. Plain strings have a
512-unit limit. Unknown keys, markup, interpolation and dynamic actions are
rejected. There are no scripts or embedded browsers.

Images, video and audio need a full `https` address without credentials. Nothing
is requested when a surface appears: the client shows the description and the
host, and loads or opens the address only when the user presses it. Otherwise an
agent misled by a web page could leak data through an address.

The tool emits compact JSON in an `a2ui` code fence through the persisted
assistant text stream. Older clients show code. Both clients revalidate even
handwritten fences and render up to eight new surfaces per message. A form is
untrusted agent content. Never enter secrets. Only an explicit button press
queues a user message containing the surface, button, event name and values.
It cannot answer permission prompts. Busy threads use the normal queue and
completed turns can receive a follow-up. Failed sends can be retried.
Edits and the submit lock last only while the form is mounted. Reloading
restores the latest surface and any sent replies from thread history.
