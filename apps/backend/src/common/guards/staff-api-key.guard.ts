import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import type { SessionUser } from '@tellerklar-restaurant/types';
import { PrismaService } from '../../prisma/prisma.service';
import {
  effectivePermissions,
  permissionInclude,
} from '../../auth/effective-permissions';
import type { AuthenticatedRequest } from '../types/authenticated-request';
import { envLimit, KeyRateLimiter } from './key-rate-limiter';

// Authenticates the MCP server (src/mcp/) via a personal access token
// (StaffApiKey) instead of the cookie-based Passport JWT session — an AI
// client has no browser cookie jar. Resolves to the exact same SessionUser
// shape a cookie session produces and writes it to request.user, so every
// existing permission check downstream (PermissionsGuard, manual
// user.permissions checks in MCP tool handlers) applies identically to
// whether the caller is a browser or an MCP client. Deliberately a
// standalone guard rather than extending JwtAuthGuard (passport-jwt) — this
// isn't a JWT, and bolting a second credential type onto the passport
// strategy would be a much larger, riskier change for the same result.
@Injectable()
export class StaffApiKeyGuard implements CanActivate {
  private readonly limiter = new KeyRateLimiter();
  private readonly limit = envLimit('STAFF_API_KEY_LIMIT_PER_MIN', 120);

  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request: AuthenticatedRequest = context.switchToHttp().getRequest();

    const header = request.headers.authorization;
    const rawToken = header?.startsWith('Bearer ')
      ? header.slice('Bearer '.length).trim()
      : null;
    if (!rawToken) {
      throw new UnauthorizedException(
        'Missing Authorization: Bearer <api key> header',
      );
    }

    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const key = await this.prisma.staffApiKey.findUnique({
      where: { tokenHash },
      include: {
        user: { include: permissionInclude },
      },
    });

    if (!key || key.revokedAt) {
      throw new UnauthorizedException('Invalid or revoked API key');
    }
    if (!key.user.isActive) {
      throw new UnauthorizedException('Staff account is not active');
    }

    const retryAfter = this.limiter.hit(key.id, this.limit);
    if (retryAfter > 0) {
      context
        .switchToHttp()
        .getResponse<Response>()
        .setHeader('Retry-After', String(retryAfter));
      throw new HttpException(
        'Too many requests for this API key - slow down and retry later',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const sessionUser: SessionUser = {
      id: key.user.id,
      restaurantId: key.user.restaurantId,
      name: key.user.name,
      roleId: key.user.roleId,
      roleName: key.user.role.name,
      permissions: effectivePermissions(key.user),
    };
    request.user = sessionUser;

    // Best-effort — must never block an already-authenticated request.
    this.prisma.staffApiKey
      .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);

    return true;
  }
}
