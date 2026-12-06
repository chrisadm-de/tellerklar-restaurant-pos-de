# TellerKlar 1.47.8

Image update + restart. **Three additive database migrations (run automatically); no configuration change.** Update straight from 1.47.7.

- Kitchen: hold a ticket and fire it later for course pacing. Holding is a separate button; NEW still advances straight to ACCEPTED, so restaurants that do not use it see no change. Held tickets count as in the kitchen for table status.
- Reports: production variance (expected vs actual ingredient use across posted production vouchers, complete range, unknown expectations shown) and sales vs actual ingredient usage (from the recipe version recorded on each order line, scaled by the recipe's output quantity).
- Security: public QR order payloads are size-bounded; a report-only Content-Security-Policy with per-request nonces is rolled out across the staff web app.
- Setup errors, allergen validation and offline dish matching follow the staff language.
- Scheduled orders are released with one branch lookup per batch instead of one per order.
- Backend image pinned to Alpine 3.22 so the PostgreSQL 16 client used by Backup keeps installing.
