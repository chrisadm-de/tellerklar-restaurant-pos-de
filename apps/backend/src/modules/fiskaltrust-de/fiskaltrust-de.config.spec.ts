/* eslint-disable @typescript-eslint/require-await -- hand-built prisma fakes are the point */
// Per-branch fiskaltrust connection: the settings row wins, the environment is
// the fallback, the access token is sealed and never leaves the server.
import { ConfigService } from '@nestjs/config';
import { FiskaltrustDeConfigService } from './fiskaltrust-de.config';
import { encryptSecret } from '../../integration-hub/secret-box';

// The sealing helper refuses to run without key material; the production key
// comes from env, so the spec supplies a throwaway one before any encrypt call.
process.env.JWT_SECRET = 'spec-only-jwt-secret-value-0123456789';

const ENV: Record<string, string> = {
  FISKALTRUST_DE_ENABLED: 'true',
  FISKALTRUST_DE_MODE: 'cloud',
  FISKALTRUST_DE_URL: 'https://pos-api.fiskaltrust.cloud',
  FISKALTRUST_DE_CASHBOX_ID: '11111111-1111-4111-8111-111111111111',
  FISKALTRUST_DE_ACCESS_TOKEN: 'env-token',
  FISKALTRUST_DE_SANDBOX: 'false',
};
const config = { get: (k: string) => ENV[k] } as unknown as ConfigService;

function prisma(row: unknown) {
  const writes: Array<{ op: string; data: unknown }> = [];
  return {
    writes,
    fiskaltrustDeSettings: {
      findUnique: async () => row,
      update: async (a: { data: unknown }) => {
        writes.push({ op: 'update', data: a.data });
        return a.data;
      },
      create: async (a: { data: unknown }) => {
        writes.push({ op: 'create', data: a.data });
        return a.data;
      },
    },
    branch: {
      findFirst: async () => ({ id: 'b1', country: 'DE' }),
    },
  } as never;
}

const row = {
  enabled: true,
  mode: 'CLOUD',
  url: 'https://pos-api-sandbox.fiskaltrust.cloud',
  cashboxId: '22222222-2222-4222-8222-222222222222',
  accessTokenEncrypted: encryptSecret('branch-token', 'fiskaltrust-de:b1'),
  sandbox: true,
  posSystemId: null,
  terminalId: null,
};

describe('fiskaltrust per-branch config', () => {
  it('falls back to the environment when no row exists', async () => {
    const svc = new FiskaltrustDeConfigService(prisma(null), config);
    const cfg = await svc.resolve('b1');
    expect(cfg.source).toBe('env');
    expect(cfg.enabled).toBe(true);
    expect(cfg.accessToken).toBe('env-token');
    expect(cfg.sandbox).toBe(false);
  });

  it('prefers the branch row and decrypts its token', async () => {
    const svc = new FiskaltrustDeConfigService(prisma(row), config);
    const cfg = await svc.resolve('b1');
    expect(cfg.source).toBe('branch');
    expect(cfg.cashboxId).toBe('22222222-2222-4222-8222-222222222222');
    expect(cfg.accessToken).toBe('branch-token');
    expect(cfg.sandbox).toBe(true);
  });

  it('refuses to sign when the stored token no longer decrypts', async () => {
    const tampered = {
      ...row,
      accessTokenEncrypted: encryptSecret('x', 'fiskaltrust-de:other-branch'),
    };
    const svc = new FiskaltrustDeConfigService(prisma(tampered), config);
    const cfg = await svc.resolve('b1');
    expect(cfg.accessToken).toBe('');
    expect(cfg.enabled).toBe(false); // cloud mode needs a token
  });

  it('never returns the token in the settings view', async () => {
    const svc = new FiskaltrustDeConfigService(prisma(row), config);
    const view = await svc.load('r1', 'b1');
    expect(view.hasAccessToken).toBe(true);
    expect(JSON.stringify(view)).not.toContain('branch-token');
  });

  it('seals a newly entered token and keeps the stored one when blank', async () => {
    const p = prisma(row) as unknown as {
      writes: Array<{ op: string; data: Record<string, unknown> }>;
    };
    const svc = new FiskaltrustDeConfigService(p as never, config);

    await svc.save('r1', 'b1', {
      enabled: true,
      mode: 'cloud',
      url: row.url,
      cashboxId: row.cashboxId,
      accessToken: undefined, // blank = keep
      sandbox: true,
      posSystemId: '',
      terminalId: '',
    });
    expect(p.writes[0].data).not.toHaveProperty('accessTokenEncrypted');

    p.writes.length = 0;
    await svc.save('r1', 'b1', {
      enabled: true,
      mode: 'cloud',
      url: row.url,
      cashboxId: row.cashboxId,
      accessToken: 'new-token',
      sandbox: true,
      posSystemId: '',
      terminalId: '',
    });
    const sealed = p.writes[0].data.accessTokenEncrypted as string;
    expect(sealed).not.toContain('new-token'); // stored encrypted
    expect(sealed.startsWith('v1.')).toBe(true);
  });

  it('rejects enabling a cloud branch without a CashBox id', async () => {
    const svc = new FiskaltrustDeConfigService(prisma(null), config);
    await expect(
      svc.save('r1', 'b1', {
        enabled: true,
        mode: 'cloud',
        url: 'https://pos-api.fiskaltrust.cloud',
        cashboxId: '',
        accessToken: 't',
        sandbox: false,
        posSystemId: '',
        terminalId: '',
      }),
    ).rejects.toThrow(/CASHBOX_MISSING/);
  });

  it('validates the CashBox id shape', () => {
    expect(FiskaltrustDeConfigService.validateCashBoxId('')).toBe(true);
    expect(
      FiskaltrustDeConfigService.validateCashBoxId(
        '22222222-2222-4222-8222-222222222222',
      ),
    ).toBe(true);
    expect(
      FiskaltrustDeConfigService.validateCashBoxId('not-a-guid'),
    ).toBe(false);
  });
});
