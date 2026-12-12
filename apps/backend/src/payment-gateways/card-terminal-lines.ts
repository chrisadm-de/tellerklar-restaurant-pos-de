// Terminal-charge details rendered on the fiscal receipt and the printed
// bill: card network, masked PAN, authorisation code, reading terminal and
// charging moment — the block a card terminal prints on its own receipt
// (fiskaltrust: ftPayItemCaseData.cbPayItemLines, docs
// "Additional Lines on the Receipt" → Payment receipts). DE-market wording;
// PAN is masked per PCI (last four only), never the full number.

export interface CardTerminalDetails {
  network: string;
  description?: string | null;
  last4: string;
  authorizationCode: string | null;
  readerId: string | null;
  chargedAt: string | null;
}

/** 'visa' → VISA, 'mastercard' → MASTERCARD, unknown → upper-case raw. */
function networkLabel(network: string): string {
  return network.toUpperCase();
}

/**
 * Receipt lines for one card payment, in terminal-receipt layout (network
 * and PAN, authorisation, terminal, moment, amount). Empty when the charge
 * carries no card details, so non-card payments print no block.
 */
export function cardTerminalLines(
  d: CardTerminalDetails,
  amount: string,
): string[] {
  if (!d.last4) return [];
  const lines = [
    `${networkLabel(d.network)} XXXXXXXXXXXX${d.last4}`,
  ];
  if (d.description) lines.push(d.description);
  if (d.authorizationCode) lines.push(`Auth.-Code: ${d.authorizationCode}`);
  if (d.readerId) lines.push(`Terminal: ${d.readerId}`);
  if (d.chargedAt) {
    // UTC ISO → DE local reading: keep the ISO instant verifiable, but show a
    // German-style stamp the cashier can compare against the terminal slip.
    const m = d.chargedAt.match(
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/,
    );
    if (m) {
      lines.push(
        `Datum/Uhrzeit (UTC): ${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}:${m[6]}`,
      );
    } else {
      lines.push(`Datum/Uhrzeit (UTC): ${d.chargedAt}`);
    }
  }
  lines.push(`Betrag: ${amount}`);
  return lines;
}

/** Reader id is the provider's reader serial/ID; we print it as given. */
export function readerLabel(readerId: string | null): string | null {
  return readerId ?? null;
}
