import type { Hono } from "hono";
import {
  adminPermissions,
  adminApiBasePath,
  type AdminUsersResponseDto
} from "@imageshow/shared/browser";
import {
  apiSuccess,
  privateCacheableApiSuccess
} from "../core/http/responses.ts";
import { readJsonBody } from "../core/http/json-body.ts";
import { requireAdminPermission } from "../users/admin-authorization.ts";
import { adminSessionOf } from "../core/http/admin-session-context.ts";
import { redis } from "../core/redis/client.ts";
import { adminUsernameInput } from "../users/credentials.ts";
import { parse } from "./validation/parse.ts";
import {
  userCreateInput,
  userPasswordInput
} from "./validation/users.ts";
import {
  createAdminAccount,
  deleteAdminAccount,
  listAdminAccounts,
  resetAdminAccountPassword
} from "../users/admin-accounts.ts";
import {
  adminSessionRedisClient,
  invalidateCommittedAdminSessionsByUsername
} from "../users/session-invalidation.ts";

const sessionRedis = adminSessionRedisClient(redis);

export function registerAdminUserRoutes(app: Hono) {
  app.use(`${adminApiBasePath}/users`, requireAdminPermission(adminPermissions.usersManage));
  app.use(`${adminApiBasePath}/users/*`, requireAdminPermission(adminPermissions.usersManage));

  app.get(`${adminApiBasePath}/users`, async (c) => {
    const response = {
      items: await listAdminAccounts(adminSessionOf(c).role)
    } satisfies AdminUsersResponseDto;
    return privateCacheableApiSuccess(c, response);
  });

  app.post(`${adminApiBasePath}/users`, async (c) => {
    const input = parse(userCreateInput, await readJsonBody(c));
    await createAdminAccount(adminSessionOf(c).role, input.username, input.password, input.role);
    return c.json(apiSuccess());
  });

  app.post(`${adminApiBasePath}/users/:username/password`, async (c) => {
    const username = parse(adminUsernameInput, c.req.param("username"));
    const input = parse(userPasswordInput, await readJsonBody(c));
    const [staleCredentialVersion, validCredentialVersion] = await resetAdminAccountPassword(
      adminSessionOf(c).role,
      username,
      input.password
    );
    await invalidateCommittedAdminSessionsByUsername(sessionRedis, username, {
      operation: "password_reset",
      staleCredentialVersion,
      validCredentialVersion
    });
    return c.json(apiSuccess());
  });

  app.post(`${adminApiBasePath}/users/:username/delete`, async (c) => {
    const username = parse(adminUsernameInput, c.req.param("username"));
    const staleCredentialVersion = await deleteAdminAccount(adminSessionOf(c).role, username);
    await invalidateCommittedAdminSessionsByUsername(sessionRedis, username, {
      operation: "account_delete",
      staleCredentialVersion
    });
    return c.json(apiSuccess());
  });
}
