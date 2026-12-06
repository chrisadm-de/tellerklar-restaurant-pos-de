# TellerKlar 1.47.3

Security release. **Update if one server hosts more than one restaurant.** Single-restaurant installs were not reachable by this problem. Image update + restart. **No database changes; no configuration change; existing accounts and data are untouched.**

- **Restaurants on one server are now kept apart even when a request leaves out the branch.** A signed-in user of one restaurant could read another restaurant's orders, bills, receipts, kitchen tickets and menu by omitting the branch from the request. Every request must now name one of your own branches, otherwise it is refused. Found in our own audit; we are not aware of it being used.
- **PIN sign-in locks after 8 wrong PINs for 15 minutes**, per account. Password sign-in still works, so a locked cashier can get in.
- **Allergy notes are kept.** Merging two orders no longer overwrites the other order's note, splitting a bill keeps the original note, and the browser-printed kitchen ticket now shows the order note. See [FOOD-SAFETY](FOOD-SAFETY.md) for what TellerKlar does and does not record.
- An invalid payment-gateway credential mode now answers 400 instead of 500.
