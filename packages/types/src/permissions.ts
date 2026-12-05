// Single source of truth for the granular permission list (spec: "Every
// permission should be individually configurable"). Backend seeds these as
// Permission rows; frontend uses the same keys to gate UI (buttons/routes).
// Extend this list as later-phase modules land — never hardcode a role
// check in business logic, always check a permission key.

export const PERMISSIONS = [
  { key: "sales.view", label: "View Sales", category: "Sales" },
  { key: "dashboard.sales.view", label: "View Dashboard Revenue & Sales Reports", category: "Sales" },
  { key: "orders.create", label: "Create Orders", category: "Orders" },
  { key: "orders.edit", label: "Edit Orders", category: "Orders" },
  { key: "orders.cancel", label: "Cancel Orders", category: "Orders" },
  { key: "orders.accept", label: "Accept / Decline Incoming Orders", category: "Orders" },
  { key: "discounts.apply", label: "Apply Discounts", category: "Orders" },
  { key: "discounts.unlimited", label: "Discount Above the Cashier Limit", category: "Orders" },
  { key: "refunds.process", label: "Process Refunds", category: "Orders" },
  { key: "orders.delete", label: "Delete Past Transactions (admin password)", category: "Orders" },
  { key: "bills.print", label: "Print Bills", category: "Orders" },
  { key: "tables.view", label: "View Floors & Tables (read-only)", category: "Tables" },
  { key: "tables.manage", label: "Manage Tables", category: "Tables" },
  { key: "menu.view", label: "View Menu (read-only)", category: "Menu" },
  { key: "menu.manage", label: "Manage Menu", category: "Menu" },
  { key: "allergens.view", label: "View Allergen Evidence", category: "Menu" },
  { key: "allergens.manage", label: "Manage Allergen Declarations", category: "Menu" },
  { key: "allergens.review", label: "Review Allergen Declarations", category: "Menu" },
  { key: "inventory.manage", label: "Manage Inventory", category: "Inventory" },
  { key: "reports.access", label: "Access Reports", category: "Reports" },
  { key: "users.manage", label: "Manage Users", category: "Admin" },
  { key: "reports.financial.view", label: "View Financial Reports", category: "Reports" },
  { key: "data.export", label: "Export Data", category: "Reports" },
  { key: "kds.manage", label: "Manage Kitchen Display", category: "Kitchen" },
  { key: "reservations.manage", label: "Manage Reservations", category: "Reservations" },
  { key: "settings.manage", label: "Manage Settings", category: "Admin" },
  { key: "customers.manage", label: "Manage Customers & Loyalty", category: "CRM" },
  { key: "audit_log.view", label: "View Audit Log", category: "Admin" },
  { key: "roles.manage", label: "Manage Roles", category: "Admin" },
  { key: "backup.manage", label: "Manage Backups", category: "Admin" },
  { key: "attendance.manage", label: "Manage Staff Attendance", category: "Staff" },
  { key: "delivery.manage", label: "Manage Deliveries", category: "Delivery" },
  { key: "delivery.rider", label: "Use the Rider App (own deliveries)", category: "Delivery" },
  { key: "staff.manage", label: "Manage Staff Schedules, Leave & Payroll", category: "Staff" },
  { key: "accounting.manage", label: "Manage Accounting", category: "Accounting" },
  { key: "expenses.submit", label: "Submit Expenses for Approval", category: "Accounting" },
  { key: "expenses.approve", label: "Approve or Reject Expenses", category: "Accounting" },
  { key: "pettycash.manage", label: "Keep the Petty Cash Box", category: "Accounting" },
  { key: "invoices.manage", label: "Issue & Manage B2B Invoices", category: "Accounting" },
  { key: "marketing.manage", label: "Manage Coupons, Promotions & Campaigns", category: "Marketing" },
  { key: "operations.manage", label: "Manage Equipment & Documents", category: "Operations" },
  { key: "system.update", label: "Manage App Updates", category: "Admin" },
  { key: "production.record", label: "Record Daily Production & Food Waste", category: "Inventory" },
  { key: "production.void", label: "Reverse Production & Approve Food Waste", category: "Inventory" },
  { key: "production.post", label: "Post Production Batches (drafting needs only Record)", category: "Inventory" },
  { key: "production.report", label: "View Manufacturing Reports", category: "Inventory" },
  { key: "production.quality", label: "Record Batch Quality Inspection Results", category: "Inventory" },
  { key: "journal.manage", label: "Manage the Stock Journal (all entry types, link menu items to stock)", category: "Inventory" },
  { key: "menu.price", label: "Change Menu Selling Prices from the Stock Journal", category: "Menu" },
  { key: "nfc.manage", label: "Manage NFC Table Tags & Table Ordering Mode", category: "Tables" },
  { key: "table.session", label: "Open & Close Table Sessions (guest ordering codes)", category: "Tables" },
  { key: "ratings.view", label: "View Customer Ratings", category: "CRM" },
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number]["key"];

// A "manage" permission always includes its read-only counterpart, so roles
// that predate the *.view keys (and custom roles) keep working unchanged.
export const PERMISSION_IMPLIES: Partial<Record<PermissionKey, PermissionKey[]>> = {
  "menu.manage": ["menu.view"],
  "allergens.manage": ["allergens.view"],
  "allergens.review": ["allergens.view"],
  // Accounting managers keep recording expenses directly, as before, and also run the petty cash box.
  "accounting.manage": ["expenses.submit", "expenses.approve", "pettycash.manage"],
  "tables.manage": ["tables.view"],
  // Whoever manages inventory may also record and reverse production.
  "inventory.manage": ["production.record", "production.void", "production.post", "production.report", "production.quality", "journal.manage"],
  // The Stock Journal manager runs every kind of journal entry, so it carries all the production permissions too.
  "journal.manage": ["production.record", "production.void", "production.post", "production.report", "production.quality"],
};

/** True when `held` satisfies `required`, directly or through PERMISSION_IMPLIES. */
export function permissionSatisfied(held: readonly string[], required: string): boolean {
  // A live DENY override is carried as `!key` by effectivePermissions(). It
  // wins over both direct grants and implied permissions.
  if (held.includes(`!${required}`)) return false;
  if (held.includes(required)) return true;
  return Object.entries(PERMISSION_IMPLIES).some(
    ([owner, implied]) => held.includes(owner) && (implied as string[]).includes(required),
  );
}

// Dashboard revenue/trends and the sales-total reports. Deliberately NOT
// implied by sales.view (RESTAURANT_MANAGER holds that one).
export const SALES_DASHBOARD_DEFAULT_ROLES = [
  "OWNER", "ADMINISTRATOR", "ACCOUNTANT", "CASHIER",
] as const;

export const STAFF_ROLES = [
  "OWNER",
  "ADMINISTRATOR",
  "RESTAURANT_MANAGER",
  "CASHIER",
  "WAITER",
  "KITCHEN_STAFF",
  "CHEF",
  "BARTENDER",
  "DELIVERY_STAFF",
  "ACCOUNTANT",
  "INVENTORY_MANAGER",
  "STOCK_JOURNAL_MANAGER",
] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];

// Default permission bundles per role — seeded on first boot, but every
// permission remains individually toggleable afterward (stored per-role in
// the DB, this is just the initial grant set).
export const DEFAULT_ROLE_PERMISSIONS: Record<StaffRole, PermissionKey[]> = {
  OWNER: PERMISSIONS.map((p) => p.key),
  ADMINISTRATOR: PERMISSIONS.map((p) => p.key),
  RESTAURANT_MANAGER: [
    "sales.view", "orders.create", "orders.edit", "orders.cancel", "orders.accept",
    "discounts.apply", "discounts.unlimited", "bills.print", "tables.manage", "tables.view", "menu.manage", "menu.view",
    "inventory.manage", "reports.access", "kds.manage",
    "reservations.manage", "customers.manage", "refunds.process",
    "attendance.manage", "delivery.manage", "staff.manage", "accounting.manage", "invoices.manage", "marketing.manage", "operations.manage",
    "menu.price", "table.session", "ratings.view", "nfc.manage",
  ],
  CASHIER: [
    "table.session", "orders.create", "orders.edit", "orders.accept", "bills.print", "discounts.apply",
    "sales.view", "customers.manage", "dashboard.sales.view",
    "menu.view", "tables.view", "expenses.submit",
  ],
  // Waiters read the menu and floor plan and run orders; they cannot edit
  // either, and have no revenue access.
  WAITER: ["table.session", "orders.create", "orders.edit", "orders.accept", "tables.view", "menu.view", "bills.print"],
  KITCHEN_STAFF: ["kds.manage", "orders.accept", "production.record", "production.post"],
  CHEF: ["kds.manage", "orders.accept", "menu.manage", "menu.view", "production.record", "production.post", "production.quality"],
  BARTENDER: ["orders.create", "orders.accept", "kds.manage", "menu.view", "tables.view"],
  DELIVERY_STAFF: ["orders.edit", "delivery.manage", "delivery.rider"],
  ACCOUNTANT: ["sales.view", "dashboard.sales.view", "reports.access", "reports.financial.view", "data.export", "accounting.manage", "invoices.manage"],
  INVENTORY_MANAGER: ["inventory.manage", "reports.access"],
  // Runs the Stock Journal (production, transfers, waste, corrections, quality, reversals) and can see the menu,
  // but not suppliers, purchasing, recipes or other inventory settings.
  STOCK_JOURNAL_MANAGER: ["journal.manage", "menu.view"],
};
