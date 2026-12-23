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
- ChoicePicker needs a label, a bound value, `options` of unique
  `{label,value}` pairs and variant `mutuallyExclusive` or `multipleSelection`.
  Optional flat `dataModel` entries initialize input strings or arrays of option
  IDs. Defaults are the empty string and empty array.
- The Quotient catalog `urn:quotient:tables:1` defines only Table. Set its
  `@catalogId` to that identifier. Supply `columns` as header strings and
  `rows` as equally wide arrays of strings. Catalog IDs are never fetched.

## Limits and safety

Allow 16,384 UTF-16 units per message, 64 components, eight levels, 32 options,
50 rows and eight columns. Use ASCII identifiers starting with a letter, then
letters, digits or underscores, at most 48 characters. Plain strings have a
512-unit limit. Unknown keys, markup, interpolation, calls and dynamic actions
are rejected. There are no scripts, embedded browsers, links or resource loads.

The tool emits compact JSON in an `a2ui` code fence through the persisted
assistant text stream. Older clients show code. Both clients revalidate even
handwritten fences and render up to eight surfaces per message. A form is
untrusted agent content. Never enter secrets. Only an explicit button press
queues a user message containing the surface, button, event name and values.
It cannot answer permission prompts. Busy threads use the normal queue and
completed turns can receive a follow-up. Failed sends can be retried.
Edits and the submit lock last only while the form is mounted. Reloading
restores the original surface and any sent replies from thread history.
