import { ForbiddenException } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { RegisterDto } from '@tellerklar-restaurant/types';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import type { SetupTokenService } from './setup-token.service';
import type { TwoFactorService } from './two-factor.service';

describe('First-run signup localization contract', () => {
  it.each([undefined, 'wrong-token'])(
    'rejects token %s with a stable code before any account can be created',
    async (setupToken) => {
      const prisma = {
        restaurant: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const token = { verify: jest.fn().mockReturnValue(false) };
      const service = new AuthService(
        prisma as unknown as PrismaService,
        {} as JwtService,
        {} as TwoFactorService,
        token as unknown as SetupTokenService,
      );
      let error: unknown;
      try {
        await service.register({ setupToken } as RegisterDto);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getStatus()).toBe(403);
      const response = (error as ForbiddenException).getResponse();
      expect(response).toHaveProperty('code', 'SETUP_TOKEN_REQUIRED');
      expect(response).toHaveProperty(
        'message',
        expect.stringContaining('valid setup token'),
      );
    },
  );
});
