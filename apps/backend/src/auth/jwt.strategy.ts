import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import type { SessionUser } from '@tellerklar-restaurant/types';
import { ExtractJwt, Strategy } from 'passport-jwt';
import {
  effectivePermissions,
  permissionInclude,
} from './effective-permissions';
import { PrismaService } from '../prisma/prisma.service';

interface JwtPayload {
  sub: string;
  /** Set when the session was created by a phone: that phone's id. */
  did?: string;
  /** Milliseconds since epoch when the session was issued (the library's own `iat` only has 1s resolution). */
  ms?: number;
}

/**
 * A session is dead if it was issued before the moment the account's sessions were revoked. Millisecond
 * resolution matters: with whole seconds, signing in right after a password change could land in the same
 * second as the change and be revoked by mistake.
 */
export function isRevoked(
  issuedAtMs: number | undefined,
  validFrom: Date | null | undefined,
): boolean {
  if (!validFrom) return false;
  if (typeof issuedAtMs !== 'number') return true; // issued before this check existed, so before the revocation
  return issuedAtMs < validFrom.getTime();
}

const cookieExtractor = (req: {
  cookies?: Record<string, string>;
}): string | null => {
  return req.cookies?.['tellerklar_session'] ?? null;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([cookieExtractor]),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<SessionUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: permissionInclude,
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Session no longer valid');
    }

    if (isRevoked(payload.ms, user.sessionsValidFrom)) {
      throw new UnauthorizedException('Session no longer valid');
    }

    if (payload.did) {
      const device = await this.prisma.posDevice.findUnique({
        where: {
          restaurantId_deviceId: {
            restaurantId: user.restaurantId,
            deviceId: payload.did,
          },
        },
        select: { revokedAt: true },
      });
      if (device?.revokedAt) {
        throw new UnauthorizedException({
          message: 'This phone was removed by the owner.',
          code: 'DEVICE_REVOKED',
        });
      }
    }

    return {
      id: user.id,
      restaurantId: user.restaurantId,
      name: user.name,
      roleId: user.roleId,
      roleName: user.role.name,
      permissions: effectivePermissions(user),
    };
  }
}
