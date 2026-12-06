# TellerKlar 1.47.4

Image update + restart. **One additive database migration (new allergen tables, empty and unused unless you turn the feature on); existing accounts and data are untouched.**

- **UPI payment QR codes open correctly.** Some UPI apps (personal and BharatPe-style ids such as `...@yesbankltd`) showed "bank name can't load". The payment link now keeps the `@` in the UPI id and no longer sends a transaction reference.
- **New tables no longer stack on top of each other.** Adding a table, or several at once, now places it in the first free spot on the floor instead of the top-left corner.
- **Sidebar pin button works while the menu preview is open.**
- **Screen readers hear new kitchen tickets, incoming orders and cart changes** in the kitchen display and POS. Imports of menu items and stock no longer insert one row at a time.
- **Allergen declarations (optional, off by default).** Record supplier declarations per ingredient, dish and modifier, with an explicit "unknown". This is a record-keeping aid, not a certification; see [ALLERGENS](ALLERGENS.md).
