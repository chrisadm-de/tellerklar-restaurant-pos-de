// scripts/dev/validate-xrechnung-sample.mjs — KoSIT CI proof.
//
// Steps:
// 1. compile the cii-writer standalone (tsc)
// 2. emit a deterministic sample invoice CII document
// 3. run the KoSIT validator against the released XRechnung 3.0.2 scenarios
//    and fail the step unless the document is ACCEPTABLE.
//
// Env: XR_VALIDATOR_JAR (validator-…-standalone.jar),
//      XR_SCENARIOS_XML (validator-configuration scenarios.xml).

import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const validatorJar = process.env.XR_VALIDATOR_JAR;
const scenariosXml = process.env.XR_SCENARIOS_XML;
if (!validatorJar || !scenariosXml) {
  console.error(
    'Set XR_VALIDATOR_JAR and XR_SCENARIOS_XML (downloaded from the ' +
      'itplr-kosit/validator and validator-configuration-xrechnung releases).',
  );
  process.exit(1);
}

// Compile inside the backend tree so module resolution finds the workspace
// packages (@tellerklar-restaurant/types) — a /tmp outDir cannot resolve them.
const backendDir = join(repoRoot, 'apps', 'backend');
const work = mkdtempSync(join(backendDir, '.xr-tmp-'));
execSync(
  `npx tsc src/modules/invoices/cii-writer.ts --outDir "${join(work, 'cjs')}" ` +
    '--module commonjs --target es2022 --moduleResolution node ' +
    '--esModuleInterop --skipLibCheck --noEmitOnError',
  { cwd: backendDir, stdio: 'inherit' },
);

// Deterministic sample: two lines at 19 % and 7 %, buyer with VAT ID and
// e-mail, buyer reference, SEPA payment instructions. Every figure reconciles
// (Σ lines = totals, per-rate breakdown = BT-116..122).
const invoice = {
  id: 'inv1',
  invoiceNumber: 'XR-CI-0001',
  branchId: 'b1',
  customerId: 'c1',
  customerName: 'Muster Kundin GmbH',
  orderId: null,
  issuedAt: '2026-12-04T09:00:00.000Z',
  dueAt: '2026-12-18T09:00:00.000Z',
  currency: 'EUR',
  buyerReference: 'AB-2026-4711',
  buyer: {
    name: 'Muster Kundin GmbH',
    line1: 'Kundenweg 12',
    city: 'Hamburg',
    zip: '20095',
    countryCode: 'DE',
    vatId: 'DE987654321',
    email: 'ap@muster-kundin.de',
  },
  status: 'ISSUED',
  netTotal: 112,
  taxTotal: 19.84,
  grossTotal: 131.84,
  taxBreakdown: [
    { vatRate: 7, net: 12, tax: 0.84, gross: 12.84 },
    { vatRate: 19, net: 100, tax: 19, gross: 119 },
  ],
  lines: [
    {
      description: 'Catering Buffet 2026-12-04',
      quantity: 1,
      unitNet: 100,
      vatRate: 19,
      lineNet: 100,
      lineTax: 19,
    },
    {
      description: 'Getraenkepaket',
      quantity: 2,
      unitNet: 6,
      vatRate: 7,
      lineNet: 12,
      lineTax: 0.84,
    },
  ],
  fiscal: null,
};
const seller = {
  name: 'Restaurant Beispiel GmbH',
  vatId: 'DE123456789',
  countryCode: 'DE',
  line1: 'Speisegasse 5',
  city: 'Berlin',
  zip: '10115',
  email: 'rechnung@restaurant-beispiel.de',
  iban: 'DE02120300000000202051',
};

const { buildInvoiceCii } = await import(
  'file://' + join(work, 'cjs', 'cii-writer.js')
);
const xml = buildInvoiceCii(invoice, seller);
const sampleFile = join(work, 'sample.xml');
writeFileSync(sampleFile, xml);

// node_modules resolution for the compiled module ran against the backend
// directory; the import already resolved via the workspace, nothing else here.
const out = execSync(
  `java -jar "${validatorJar}" -s "${scenariosXml}" "${sampleFile}"`,
  { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).toString();
console.log(out);

const acceptable =
  out.includes('Acceptable:  1') || /Acceptable:\s+1\b/.test(out);
unlinkSync(sampleFile);
execSync(`rm -rf "${work}"`);
if (!acceptable) {
  console.error(
    'XRechnung sample REJECTED by the KoSIT validator — fix the writer.',
  );
  process.exit(1);
}
console.log('XRechnung sample ACCEPTED by the KoSIT validator.');
