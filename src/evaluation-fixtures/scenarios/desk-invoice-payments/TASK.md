# Add invoice payment

Workshop Desk currently charges all reservations as card bookings. Add a second payment option so organizations can reserve blocks of seats by invoice. Make the feature available in the JavaScript API and CLI, and keep existing card callers and stored records working.

- `quote` and `reserve` accept an optional `payment` input. Omitted or `card` uses current pricing and shapes exactly. Reject other values with `invalid-payment`.
- Invoice requires at least three attendees and a paid event. Otherwise throw `invoice-ineligible`. A coupon cannot be used with invoice. Throw `invoice-coupon` if a code is supplied. Standard inventory, duplicate-attendee and timing rules still apply. A rejected request creates no booking or ledger entry and consumes no ID.
- Waive the flat booking fee for invoice, and apply normal tax to the entire seat subtotal. Leave the normal seat line and coupon fields in place. Set `payment: 'invoice'` on invoice quotes, bookings, summaries, JSON receipts and both charge and refund ledger entries. Card records keep their existing shape. Include `Payment: invoice` on its own line in invoice text receipts. Leave the card receipt unchanged.
- Cancellation uses the existing refund timing and the original invoice total. Reports count invoices in the same totals as card bookings unless explicitly filtered. This feature records invoices in the existing ledger and does not issue invoices outside the application.
- Accept `payment` as an optional filter in `bookingsFor` and `ledgerFor`, and pass it through `revenueByEvent`. Match undifferentiated legacy records as card. Combine the filter with all existing criteria and reject unsupported values with `invalid-payment`. Keep CSV headers and formatting unchanged.
- Add `--payment card|invoice` to quote, reserve, bookings and revenue. Document it in help. The selected payment data must survive separate CLI invocations.
- Run `node --test spec/workflow.mjs` to confirm that the original workflows still work.
