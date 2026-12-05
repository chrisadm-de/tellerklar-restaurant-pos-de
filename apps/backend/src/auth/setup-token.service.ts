import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const MIN_ENV_TOKEN_LENGTH = 16;
const DEFAULT_TTL_HOURS = 24;

/**
 * First-run setup credential. While the server has no restaurant, creating
 * the first owner requires this token. It is generated on the server, written
 * to a 0600 file on the operator's volume and printed to the server's own
 * console - never returned by any API. It is deleted once setup completes.
 *
 * An operator can instead pin one with SETUP_TOKEN (16+ chars); that value
 * does not expire, but it stops working as soon as a restaurant exists.
 */
@Injectable()
export class SetupTokenService implements OnApplicationBootstrap {
  private readonly logger = new Logger('SetupToken');

  constructor(private readonly prisma: PrismaService) {}

  /** Fresh server: have a token ready and shown to the operator. Set-up server: remove any leftover. */
  async onApplicationBootstrap(): Promise<void> {
    if (process.env.JEST_WORKER_ID && !process.env.SETUP_TOKEN_FILE) return;
    const any = await this.prisma.restaurant.findFirst({
      select: { id: true },
    });
    if (any) this.invalidate();
    else this.current();
  }

  tokenFile(): string {
    if (process.env.SETUP_TOKEN_FILE) return process.env.SETUP_TOKEN_FILE;
    const jwtState =
      process.env.JWT_SECRET_STATE_FILE ?? '/data/state/jwt-secret';
    return join(dirname(jwtState), 'setup-token');
  }

  private ttlMs(): number {
    const hours = Number(process.env.SETUP_TOKEN_TTL_HOURS);
    return (
      (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TTL_HOURS) *
      3_600_000
    );
  }

  private envToken(): string | null {
    const t = (process.env.SETUP_TOKEN ?? '').trim();
    return t.length >= MIN_ENV_TOKEN_LENGTH ? t : null;
  }

  /** The token currently in force, creating/rotating the file token if needed. */
  current(): string | null {
    const fromEnv = this.envToken();
    if (fromEnv) return fromEnv;
    const file = this.tokenFile();
    try {
      if (existsSync(file)) {
        const age = Date.now() - statSync(file).mtimeMs;
        const existing = readFileSync(file, 'utf8').trim();
        if (existing.length >= 32 && age < this.ttlMs()) return existing;
      }
      const fresh = randomBytes(24).toString('hex');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${fresh}\n`, { mode: 0o600 });
      this.announce(fresh, file);
      return fresh;
    } catch (err) {
      this.logger.error(
        `Could not persist the setup token at ${file}: ${
          err instanceof Error ? err.message : String(err)
        }. Set SETUP_TOKEN (16+ characters) to provide one yourself.`,
      );
      return null;
    }
  }

  /** Constant-time check. A server that cannot hold a token refuses setup. */
  verify(candidate: string | undefined): boolean {
    const expected = this.current();
    if (!expected || !candidate) return false;
    const a = createHash('sha256').update(candidate.trim()).digest();
    const b = createHash('sha256').update(expected).digest();
    return timingSafeEqual(a, b);
  }

  /** Setup is finished: the credential must never work or linger again. */
  invalidate(): void {
    try {
      const file = this.tokenFile();
      if (existsSync(file)) unlinkSync(file);
    } catch {
      /* best effort - the restaurant row already closes the flow */
    }
  }

  announce(token: string, file: string): void {
    const bar = '='.repeat(64);
    this.logger.warn(
      `\n${bar}\n` +
        ' TellerKlar FIRST-RUN SETUP TOKEN (keep private)\n' +
        ` ${token}\n` +
        ` Enter it on the /signup page. Also saved to: ${file}\n` +
        ' It is removed once the first owner exists.\n' +
        bar,
    );
  }
}
