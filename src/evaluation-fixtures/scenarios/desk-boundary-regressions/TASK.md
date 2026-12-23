# Restore the booking boundary tests

Run `node --test spec/boundaries.mjs` to reproduce the failing boundary workflow. Fix the underlying application behavior and run that suite and `node --test spec/workflow.mjs`.

Booking and check-in normalize email addresses to lowercase after trimming. A request may fill every remaining seat exactly, while a larger request fails with `sold-out`. Coupons expire at the exact expiration instant and a quote using one then fails with `expired-coupon`. The full-refund window includes the instant exactly `refundHours` before an event. Check-in includes its exact opening time and excludes the event end. Ledger reports include the lower bound and exclude the upper bound. Keep the existing public API and error codes.
