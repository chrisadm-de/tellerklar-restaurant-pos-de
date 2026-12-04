# ZVT Protocol Reference (Card Terminal Integration)

Official ECR-Interface specification for ZVT (manufacturer-independent protocol
between payment terminals and cash register systems), used in the DE/AT market
(Fiserv/First Data, HND, PAX, Ingenico, Nexi/CCV terminals).

## Source documents

| File | Content | Pages |
|---|---|---|
| `PA00P015_13.13_final.pdf` | Application layer: Commands (0x0600 Authorization, 0x0440 Reversal, 0x0500 End-of-Day, Registration, Status), Bitmaps, Error messages | 219 |
| `PA00P016_04_en.pdf` | Transport layer: TCP connection, framing, Ack/Nak, block size | 17 |

Downloaded from the terminal vendor's open documentation portal:
- http://www.terminalhersteller.de/downloads/PA00P015_13.13_final.pdf (2025-06-24 build)
- http://terminalhersteller.de/downloads/PA00P016_04_en.pdf

## Verified command codes (from PA00P015_13.13 table of contents)

- `06 00` Registration (ch. 2.1)
- `06 01` Authorization (ch. 2.2; sub-phases Start/Read Card/Transaction/
  Intermediate Status/Release Card/Status/Receipt-Printout/Completion)
- `06 30` Reversal (ch. 2.9); `06 23` Partial-Reversal of Pre-Auth/Reservation;
  `06 25` Pre-Authorisation Reversal; `06 26` Reversal of external transaction
- `06 31` Refund (ch. 2.15)
- `06 50` End-of-Day (ch. 2.16)
- `06 03` Account Balance Request; `06 0C` Book Tip; `06 22` Pre-Authorisation
- Status-Information blocks after Authorization/Reversal and after End-of-Day
  are in ch. 3.1.1 / 3.1.3 (bitmap-driven response fields)

Note: earlier notes (and some blog posts) cite `0x0600` for Authorization and
`0x0440` for Reversal — the authoritative 13.13 spec uses `06 01` / `06 30`
as above. Implementation must follow the PDF.

## Implementation plan (planned module: `payments-terminal`)

- Own ZVT client on Node `net.Socket` (port 2001), implemented against these
  PDFs — not against a third-party npm package. Open-source cross-references
  for validation only:
  - Portalum.Zvt (C#, MIT, active) — https://github.com/Portalum/Portalum.Zvt
  - EVerest/zvt (Rust, Apache-2.0, active) — https://github.com/EVerest/zvt
  - `zvt` on npm (2020, unmaintained) — read-only protocol reference
  - `@accurateitsolutionorg/nexi-zvt-client` (2026, MIT, includes TCP mock terminal)
- Scope: only universally supported commands — Authorization, Reversal,
  End-of-Day, Status. Keep response parsing bitmap-driven and tolerant of
  unknown fields for firmware/version differences.
- Config per branch/deployment: `terminalHost`, `terminalPort` (default 2001),
  `terminalPassword` (acquirer-specific config byte; standard byte works for
  Auth/Reversal/EoD).
- Data model: `TerminalPayment` (orderId, terminalId, trace, RRN, amount,
  status PENDING/AUTHORIZED/DECLINED/REVERSED/ERROR, rawResponse); idempotent
  via trace number.
- Fiscal coupling: card payment completion writes the payment and runs the
  existing fiscal receipt flow (fiskaltrust `recordPaidOrder` / `recordRefund`)
  in the same transaction, as with all other payment methods.
- Hardware prerequisite: a ZVT-enabled terminal with TCP/IP and ZVT activated
  by the acquirer. Final acceptance testing must happen with real hardware;
  unit tests use documented byte streams plus a TCP mock terminal.

## Status

- [x] Specification PDFs downloaded into this directory
- [ ] Cross-check command codes in PDFs vs. Portalum/EVerest implementations
- [ ] Backend module (blocked on target terminal choice, but implementation
      against the standard is possible without it)
