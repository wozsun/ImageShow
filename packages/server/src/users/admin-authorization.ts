import {
  adminPermissions,
  type AdminPermission,
  type AdminRole
} from "@imageshow/shared/browser";
import type { MiddlewareHandler } from "hono";
import { ApiError } from "../core/api-error.ts";

const rolePermissionGrants = {
  super: new Set<AdminPermission>(Object.values(adminPermissions)),
  admin: new Set<AdminPermission>([
    adminPermissions.logsManage,
    adminPermissions.usersManage,
    adminPermissions.settingsManage,
    adminPermissions.storageManage,
    adminPermissions.imageStorageMigrate,
    adminPermissions.imageTrashPurge,
    adminPermissions.tagDelete,
    adminPermissions.groupDelete,
    adminPermissions.themeDelete,
    adminPermissions.authorDelete,
    adminPermissions.storageMaintenanceMigrate,
    adminPermissions.storageMaintenanceExecute,
    adminPermissions.cacheMaintenanceRebuild,
    adminPermissions.analyticsView,
    adminPermissions.analyticsManage
  ]),
  image: new Set<AdminPermission>([adminPermissions.analyticsView])
} satisfies Record<AdminRole, ReadonlySet<AdminPermission>>;

export function adminPermissionsForRole(role: AdminRole): AdminPermission[] {
  return [...rolePermissionGrants[role]];
}

export function requireAdminPermission(permission: AdminPermission): MiddlewareHandler {
  return async (context, next) => {
    const session = context.get("session");
    if (!session || !rolePermissionGrants[session.role].has(permission)) {
      throw new ApiError(
        403,
        "forbidden",
        "Permission denied",
        { permission }
      );
    }
    await next();
  };
}
