import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  type StaffRole,
} from '@tellerklar-restaurant/types';
import { PrismaService } from '../prisma/prisma.service';

// Roles this deep are meant to always hold every permission that exists —
// see DEFAULT_ROLE_PERMISSIONS in packages/types. RolePermission rows are
// normally only granted once, at signup/seed time. When a later release
// adds a new permission (e.g. kds.manage for the Kitchen Display module),
// every restaurant that signed up *before* that release never gets it
// backfilled — their OWNER silently loses access to the new nav tab/feature
// until someone creates a brand-new account, which is exactly the bug
// report this fixes: "Kitchen tab broken, but a new account worked".
const ALWAYS_FULL_ACCESS_ROLES = ['OWNER', 'ADMINISTRATOR'] as const;

// A permission that is new in a release can also be granted to the role that
// should have it by default, but only at the moment it is first created - so an
// admin who later removes it is not overruled on the next restart.
const GRANT_WHEN_CREATED: Record<string, string[]> = {
  'delivery.rider': ['DELIVERY_STAFF'],
  'production.record': ['KITCHEN_STAFF', 'CHEF'],
  'production.post': [
    'KITCHEN_STAFF',
    'CHEF',
    'RESTAURANT_MANAGER',
    'INVENTORY_MANAGER',
  ],
  'production.report': ['RESTAURANT_MANAGER', 'INVENTORY_MANAGER'],
  'production.quality': ['CHEF', 'RESTAURANT_MANAGER', 'INVENTORY_MANAGER'],
  'nfc.manage': ['RESTAURANT_MANAGER'],
  'menu.price': ['RESTAURANT_MANAGER'],
  'table.session': ['RESTAURANT_MANAGER', 'CASHIER', 'WAITER'],
  'ratings.view': ['RESTAURANT_MANAGER'],
  'expenses.submit': ['CASHIER'],
};

// System roles added after the first release. Restaurants that signed up earlier never got them, so they are
// created here, once, with their default permissions (an existing role is left exactly as the admin set it).
const ROLES_ADDED_LATER: StaffRole[] = ['STOCK_JOURNAL_MANAGER'];

@Injectable()
export class PermissionsSyncService implements OnModuleInit {
  private readonly logger = new Logger(PermissionsSyncService.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.sync();
  }

  async sync() {
    const known = new Set(
      (await this.prisma.permission.findMany({ select: { key: true } })).map(
        (p) => p.key,
      ),
    );
    for (const permission of PERMISSIONS) {
      const row = await this.prisma.permission.upsert({
        where: { key: permission.key },
        update: { label: permission.label, category: permission.category },
        create: permission,
      });
      const roleNames = GRANT_WHEN_CREATED[permission.key];
      if (roleNames && !known.has(permission.key)) {
        const roles = await this.prisma.role.findMany({
          where: { name: { in: roleNames } },
          select: { id: true },
        });
        await this.prisma.rolePermission.createMany({
          data: roles.map((r) => ({ roleId: r.id, permissionId: row.id })),
          skipDuplicates: true,
        });
        this.logger.log(
          `Granted new permission ${permission.key} to ${roles.length} ${roleNames.join('/')} role(s)`,
        );
      }
    }
    const allPermissions = await this.prisma.permission.findMany();

    await this.createMissingRoles(allPermissions);

    const roles = await this.prisma.role.findMany({
      where: { name: { in: [...ALWAYS_FULL_ACCESS_ROLES] } },
      include: { permissions: true },
    });

    for (const role of roles) {
      const grantedIds = new Set(role.permissions.map((p) => p.permissionId));
      const missing = allPermissions.filter((p) => !grantedIds.has(p.id));
      if (missing.length === 0) continue;

      await this.prisma.rolePermission.createMany({
        data: missing.map((p) => ({ roleId: role.id, permissionId: p.id })),
        skipDuplicates: true,
      });
      this.logger.log(
        `Backfilled ${missing.length} new permission(s) onto role ${role.id} (${role.name})`,
      );
    }
  }

  private async createMissingRoles(
    allPermissions: { id: string; key: string }[],
  ) {
    const idByKey = new Map(allPermissions.map((p) => [p.key, p.id]));
    const restaurants = await this.prisma.restaurant.findMany({
      select: { id: true },
    });
    for (const name of ROLES_ADDED_LATER) {
      for (const r of restaurants) {
        const exists = await this.prisma.role.findUnique({
          where: { restaurantId_name: { restaurantId: r.id, name } },
          select: { id: true },
        });
        if (exists) continue;
        const role = await this.prisma.role.create({
          data: {
            restaurantId: r.id,
            name,
            label: name.replace(/_/g, ' '),
          },
        });
        await this.prisma.rolePermission.createMany({
          data: DEFAULT_ROLE_PERMISSIONS[name]
            .map((key) => idByKey.get(key))
            .filter((id): id is string => Boolean(id))
            .map((permissionId) => ({ roleId: role.id, permissionId })),
          skipDuplicates: true,
        });
        this.logger.log(`Created role ${name} for restaurant ${r.id}`);
      }
    }
  }
}
