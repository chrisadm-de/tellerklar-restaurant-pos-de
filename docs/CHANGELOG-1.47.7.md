# TellerKlar 1.47.7

Image update + restart. **No database changes; no configuration change.**

- POS: menu cards are all the same size and fill the available width, so dish names no longer split mid-word and a card with a production-cost line no longer makes its row taller.
- Payments and the offline queue work when the server is reached over plain http on the local network (1.47.6).
- The app stays signed in when the server is briefly unreachable instead of going to the login page (1.47.6).
- Phone-only sales that the server refused sync again once the dish exists on the server (1.47.6).
