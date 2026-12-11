/**
 * fiskaltrust-de.config.ts — per-branch connection settings (KassenSichV)
 *
 * The service used to read FISKALTRUST_DE_* straight from the environment, so
 * one server could only ever talk to one CashBox and the operator could not
 * edit it. This resolver adds a DB row per branch and keeps the environment as
 * the fallback, so a branch without a row behaves exactly as before (BYODC and
 * existing installs keep working untouched).
 *
 * Resolution order for one branch:
 *   1. a FiskaltrustDeSettings row — it is authoritative, including "disabled";
 *   2. otherwise the environment (legacy path).
 *
 * The access token is sealed with AES-256-GCM bound to `fiskaltrust-de:<branchId>`,
 * so a ciphertext copied into another branch's row fails to decrypt instead of
 * silently signing with the wrong CashBox.
 *
 * License: AGPL-3.0-only (same as TellerKlar)
 */

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { decryptSecret, sealStored } from '../../integration-hub/secret-box';

export type FtMode = 'byodc' | 'cloud';

/** The values the signing path actually needs, with every fallback applied. */
export interface FtConfig {
  branchId: string | null;
  enabled: boolean;
  mode: FtMode;
  baseUrl: string;
  cashboxId: string;
  accessToken: string;
  posSystemId: string;
  terminalId: string;
  sandbox: boolean;
  source: 'branch' | 'env';
}

/** What the settings page reads. Never contains the token itself. */
export interface FtSettingsView {
  enabled: boolean;
  mode: FtMode;
  url: string;
  cashboxId: string;
  hasAccessToken: boolean;
  sandbox: boolean;
  posSystemId: string;
  terminalId: string;
  source: 'branch' | 'env';
  problems: string[];
  defaults: { posSystemId: string; terminalId: string; url: string };
}

export const FT_DEFAULT_POS_SYSTEM_ID = '3f1b0a52-6b0e-4c39-9a7e-2f5c1d8a4b10';
export const FT_DEFAULT_TERMINAL_ID = 'tellerklar-backend';
export const FT_DEFAULT_CLOUD_URL = 'https://pos-api-sandbox.fiskaltrust.cloud';
export const FT_DEFAULT_BYODC_URL = 'http://fiskaltrust-middleware:80';

// CashBox IDs are GUIDs in the fiskaltrust.Portal. Validating the shape catches
// a pasted session URL or a truncated value before it reaches the middleware.
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CACHE_TTL_MS = 15_000;

const sealContext = (branchId: string) => `fiskaltrust-de:${branchId}`;

@Injectable()
export class FiskaltrustDeConfigService {
  private readonly logger = new Logger(FiskaltrustDeConfigService.name);
  private readonly cache = new Map<string, { at: number; cfg: FtConfig }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // ─── Environment fallback (the pre-DB behaviour, unchanged) ────────────────

  private envMode(): FtMode {
    const explicit = this.config
      .get<string>('FISKALTRUST_DE_MODE')
      ?.toLowerCase();
    if (explicit === 'cloud') return 'cloud';
    if (explicit === 'byodc') return 'byodc';
    return (this.config.get<string>('FISKALTRUST_DE_URL') ?? '').includes(
      'fiskaltrust.cloud',
    )
      ? 'cloud'
      : 'byodc';
  }

  private envConfig(): FtConfig {
    const mode = this.envMode();
    const baseUrl = (
      this.config.get<string>('FISKALTRUST_DE_URL') ??
      (mode === 'cloud' ? FT_DEFAULT_CLOUD_URL : FT_DEFAULT_BYODC_URL)
    ).replace(/\/+$/, '');
    const cashboxId =
      this.config.get<string>('FISKALTRUST_DE_CASHBOX_ID') ?? '';
    const accessToken =
      this.config.get<string>('FISKALTRUST_DE_ACCESS_TOKEN') ?? '';
    const explicitSandbox = this.config.get<string>('FISKALTRUST_DE_SANDBOX');
    const sandbox =
      explicitSandbox === 'true'
        ? true
        : explicitSandbox === 'false'
          ? false
          : baseUrl.includes('sandbox');
    const enabled =
      this.config.get<string>('FISKALTRUST_DE_ENABLED') === 'true' &&
      (mode === 'cloud' ? !!cashboxId && !!accessToken : !!baseUrl);
    return {
      branchId: null,
      enabled,
      mode,
      baseUrl,
      cashboxId,
      accessToken,
      posSystemId:
        this.config.get<string>('FISKALTRUST_DE_POS_SYSTEM_ID') ??
        FT_DEFAULT_POS_SYSTEM_ID,
      terminalId:
        this.config.get<string>('FISKALTRUST_DE_TERMINAL_ID') ??
        FT_DEFAULT_TERMINAL_ID,
      sandbox,
      source: 'env',
    };
  }

  /** Environment-only config, for a call site that has no branch yet. */
  envResolved(): FtConfig {
    return this.envConfig();
  }

  /** Environment-only view, for the case where no branch is known. */
  envView(): FtSettingsView {
    const env = this.envConfig();
    return {
      enabled: env.enabled,
      mode: env.mode,
      url: env.baseUrl,
      cashboxId: env.cashboxId,
      hasAccessToken: !!env.accessToken,
      sandbox: env.sandbox,
      posSystemId: env.posSystemId,
      terminalId: env.terminalId,
      source: 'env',
      problems: this.problemsFor({ country: null, cfg: env }),
      defaults: {
        posSystemId: FT_DEFAULT_POS_SYSTEM_ID,
        terminalId: FT_DEFAULT_TERMINAL_ID,
        url: env.mode === 'cloud' ? FT_DEFAULT_CLOUD_URL : FT_DEFAULT_BYODC_URL,
      },
    };
  }

  // ─── Resolution ────────────────────────────────────────────────────────────

  /**
   * The config to sign with for one branch. Cached briefly: checkout calls it
   * inside the sale transaction, and each signing pass resolves it per receipt.
   * A settings save invalidates the entry immediately.
   */
  async resolve(branchId: string): Promise<FtConfig> {
    const hit = this.cache.get(branchId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.cfg;

    const row = await this.prisma.fiskaltrustDeSettings.findUnique({
      where: { branchId },
    });
    const cfg = row ? this.fromRow(branchId, row) : this.envConfig();
    this.cache.set(branchId, { at: Date.now(), cfg });
    return cfg;
  }

  private fromRow(
    branchId: string,
    row: {
      enabled: boolean;
      mode: string;
      url: string;
      cashboxId: string | null;
      accessTokenEncrypted: string | null;
      sandbox: boolean;
      posSystemId: string | null;
      terminalId: string | null;
    },
  ): FtConfig {
    const mode: FtMode = row.mode === 'BYODC' ? 'byodc' : 'cloud';
    let accessToken = '';
    if (row.accessTokenEncrypted) {
      try {
        accessToken = decryptSecret(
          row.accessTokenEncrypted,
          sealContext(branchId),
        );
      } catch {
        // Key rotated or the row was tampered with: never sign with a wrong
        // token. The operator must re-enter it in Settings.
        this.logger.error(
          `fiskaltrust settings for branch ${branchId}: stored access token cannot be decrypted ` +
            '(INTEGRATION_SECRET_KEY/JWT_SECRET changed?). Re-enter the token in Settings.',
        );
      }
    }
    const baseUrl = (row.url || '').replace(/\/+$/, '');
    const cashboxId = row.cashboxId ?? '';
    return {
      branchId,
      enabled:
        row.enabled &&
        (mode === 'cloud' ? !!cashboxId && !!accessToken : !!baseUrl),
      mode,
      baseUrl,
      cashboxId,
      accessToken,
      posSystemId: row.posSystemId || FT_DEFAULT_POS_SYSTEM_ID,
      terminalId: row.terminalId || FT_DEFAULT_TERMINAL_ID,
      sandbox: row.sandbox,
      source: 'branch',
    };
  }

  invalidate(branchId: string): void {
    this.cache.delete(branchId);
  }

  // ─── Read / write for the settings page ───────────────────────────────────

  private async branchOrThrow(restaurantId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, restaurantId },
      select: { id: true, country: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');
    return branch;
  }

  private problemsFor(args: {
    country: string | null;
    cfg: Pick<
      FtConfig,
      'enabled' | 'mode' | 'baseUrl' | 'cashboxId' | 'accessToken'
    >;
  }): string[] {
    const out: string[] = [];
    if (args.country !== null && args.country !== 'DE')
      out.push('COUNTRY_NOT_DE');
    if (!/^https?:\/\//i.test(args.cfg.baseUrl)) out.push('URL_INVALID');
    if (args.cfg.mode === 'cloud') {
      if (!args.cfg.cashboxId) out.push('CASHBOX_MISSING');
      if (!args.cfg.accessToken) out.push('TOKEN_MISSING');
    }
    return out;
  }

  async load(restaurantId: string, branchId: string): Promise<FtSettingsView> {
    const branch = await this.branchOrThrow(restaurantId, branchId);
    const row = await this.prisma.fiskaltrustDeSettings.findUnique({
      where: { branchId },
    });
    const cfg = row ? this.fromRow(branchId, row) : this.envConfig();
    // `problems` describes why enabling would not work, regardless of the
    // current on/off state, so the operator sees the blocker before flipping it.
    return {
      enabled: row ? row.enabled : cfg.enabled,
      mode: cfg.mode,
      url: cfg.baseUrl,
      cashboxId: cfg.cashboxId,
      hasAccessToken: !!cfg.accessToken,
      sandbox: cfg.sandbox,
      posSystemId: cfg.posSystemId,
      terminalId: cfg.terminalId,
      source: row ? 'branch' : 'env',
      problems: this.problemsFor({ country: branch.country, cfg }),
      defaults: {
        posSystemId: FT_DEFAULT_POS_SYSTEM_ID,
        terminalId: FT_DEFAULT_TERMINAL_ID,
        url: cfg.mode === 'cloud' ? FT_DEFAULT_CLOUD_URL : FT_DEFAULT_BYODC_URL,
      },
    };
  }

  async save(
    restaurantId: string,
    branchId: string,
    dto: {
      enabled: boolean;
      mode: FtMode;
      url: string;
      cashboxId: string;
      /** Omit or empty to keep the stored token. */
      accessToken?: string;
      sandbox: boolean;
      posSystemId: string;
      terminalId: string;
    },
  ): Promise<FtSettingsView> {
    const branch = await this.branchOrThrow(restaurantId, branchId);
    const url = dto.url.trim().replace(/\/+$/, '');
    const cashboxId = dto.cashboxId.trim();
    const mode: FtMode = dto.mode === 'byodc' ? 'byodc' : 'cloud';

    const existing = await this.prisma.fiskaltrustDeSettings.findUnique({
      where: { branchId },
    });
    const newToken = (dto.accessToken ?? '').trim();
    const keepsStoredToken = !newToken && !!existing?.accessTokenEncrypted;

    const problems = this.problemsFor({
      country: branch.country,
      cfg: {
        enabled: dto.enabled,
        mode,
        baseUrl: url,
        cashboxId,
        accessToken: newToken || (keepsStoredToken ? 'stored' : ''),
      },
    });
    if (dto.enabled && problems.length) {
      // BadRequest, not a bare Error: the controller surfaces this as a 400 with
      // the specific blocker instead of an opaque 500.
      throw new BadRequestException(problems.join(','));
    }

    const data = {
      enabled: dto.enabled,
      mode: mode === 'byodc' ? ('BYODC' as const) : ('CLOUD' as const),
      url,
      cashboxId: cashboxId || null,
      sandbox: dto.sandbox,
      posSystemId: dto.posSystemId.trim() || null,
      terminalId: dto.terminalId.trim() || null,
      ...(newToken
        ? { accessTokenEncrypted: sealStored(newToken, sealContext(branchId)) }
        : {}),
    };

    if (existing) {
      await this.prisma.fiskaltrustDeSettings.update({
        where: { branchId },
        data,
      });
    } else {
      await this.prisma.fiskaltrustDeSettings.create({
        data: { branchId, ...data },
      });
    }
    this.invalidate(branchId);
    return this.load(restaurantId, branchId);
  }

  /** Validation the controller uses before calling save(), so it can 400. */
  static validateCashBoxId(value: string): boolean {
    return value === '' || GUID.test(value);
  }
}
