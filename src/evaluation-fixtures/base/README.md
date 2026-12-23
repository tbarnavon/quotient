# Workshop Desk

Workshop Desk is an offline reservation and reporting application for small conferences. It uses UTC timestamps and integer cents. The JSON file supplied by `--state` holds the catalog, bookings, check-ins and ledger. Each invocation writes a complete replacement on successful mutations.

Initialize the demo with `node desk.mjs seed --state workshop.json`. Inspect the schedule with `node desk.mjs schedule --state workshop.json --day 2030-05-04`. Use `--now 2030-05-01T10:00:00Z` to quote or reserve the demo events before they start.

```sh
node desk.mjs reserve --state workshop.json --now 2030-05-01T10:00:00Z \
  --event opening --attendee 'Lee:lee@example.test' --coupon early
node desk.mjs receipt --state workshop.json --booking B1 --format text
node desk.mjs revenue --state workshop.json --format csv
```

- `catalog/` builds the room catalog and UTC schedule.
- `booking/` owns attendee validation, inventory, pricing, reservations, cancellations, check-ins and ledger entries.
- `reports/` renders receipts, manifests, revenue, occupancy, audit findings and calendar exports.
- `commands/` parses the CLI flags and connects commands to the domain and report functions.
- `state/` validates settings, reads and writes JSON, and provides demo data.

Booking prices include the seat subtotal, coupon discount, a flat booking fee when the discounted subtotal is positive, and tax on the discounted subtotal. A cancelled booking releases its seats and reverses the charge in full if cancelled at least 24 hours ahead under the default policy, or 50% otherwise. Check-in opens 45 minutes before an event and closes at its end. Email addresses are case-insensitive.
