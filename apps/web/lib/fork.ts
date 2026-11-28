// Fork identity — AGPL-3.0 §13 and the upstream trademark policy.
//
// §13 requires that everyone who uses this program over a network is offered
// the Corresponding Source of THE VERSION THEY ARE USING. Pointing at the
// upstream repository does not satisfy that once we have modified the code:
// upstream does not contain this fork's changes.
//
// The trademark policy additionally requires a fork to carry its own name and
// logo, and not to present itself as the official Nodedr release.
//
// Change the values below when rebranding — nothing else in the UI reads the
// upstream repository directly.
export const FORK = {
  /** Shown where the product introduces itself. Not the upstream mark. */
  name: "OrderRestro DE",
  /** The source of this exact build — the §13 offer. */
  sourceUrl: "https://github.com/chrisadm-de/nodedr-restaurant-pos-de-kompatibel",
  sourceLabel: "github.com/chrisadm-de/nodedr-restaurant-pos-de-kompatibel",
  /** Where users report problems with this fork. */
  issuesUrl: "https://github.com/chrisadm-de/nodedr-restaurant-pos-de-kompatibel/issues",
  /** Upstream project this is derived from — attribution, not the source offer. */
  upstreamUrl: "https://github.com/Raktim94/nodedr-restaurant-pos",
} as const;
