import type { AdminPreferences } from "./admin.ts";
import type { SiteVersionSettings } from "./settings.ts";

// Ordinary clients get up to one minute to solve a login challenge.
export const altchaSolveTimeoutMs = 60_000;
// Cap cost × maximum counter so a challenge cannot run for several minutes.
export const altchaMaximumWorkFactor = 100_000_000;

export const managedAdminRoles = ["image", "admin"] as const;
export type ManagedAdminRole = (typeof managedAdminRoles)[number];
export type AdminRole = "super" | ManagedAdminRole;

export function isAdminRole(value: unknown): value is AdminRole {
  return value === "super" || managedAdminRoles.some((role) => role === value);
}

export const adminPermissions = {
  logsManage: "logs.manage",
  usersManage: "users.manage",
  siteAdminsManage: "users.manage_site_admins",
  settingsManage: "settings.manage",
  storageManage: "storage.manage",
  imageStorageMigrate: "image.storage.migrate",
  imageTrashPurge: "image.trash.purge",
  tagDelete: "tag.delete",
  groupDelete: "group.delete",
  themeDelete: "theme.delete",
  authorDelete: "author.delete",
  storageMaintenanceMigrate: "storage.maintenance.migrate",
  storageMaintenanceExecute: "storage.maintenance.execute",
  cacheMaintenanceRebuild: "cache.maintenance.rebuild",
  analyticsView: "analytics.view",
  analyticsManage: "analytics.manage"
} as const;

export type AdminPermission = (typeof adminPermissions)[keyof typeof adminPermissions];

export function canManageAdminRole(permissions: readonly AdminPermission[], target: AdminRole) {
  switch (target) {
    case "image": return permissions.includes(adminPermissions.usersManage);
    case "admin": return permissions.includes(adminPermissions.siteAdminsManage);
    case "super": return false;
  }
}

export type AuthStateDto =
  | {
      authenticated: false;
      altcha_enabled: boolean;
      login_background: string;
    }
  | {
      authenticated: true;
      username: string;
      role: AdminRole;
      permissions: AdminPermission[];
      csrf_token: string;
      application_version: string;
      preferences: AdminPreferences;
      preferences_etag: string;
      version_settings: SiteVersionSettings;
    };

export type AdminLoginResultDto = {
  csrf_token: string;
};

export type AdminUserDto = {
  username: string;
  role: AdminRole;
};

export type AdminUsersResponseDto = {
  items: AdminUserDto[];
};
