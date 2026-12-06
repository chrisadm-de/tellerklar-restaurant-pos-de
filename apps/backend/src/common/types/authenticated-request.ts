import type { SessionUser } from '@tellerklar-restaurant/types';
import type { Request } from 'express';

export interface AuthenticatedRequest extends Request {
  user: SessionUser;
}
