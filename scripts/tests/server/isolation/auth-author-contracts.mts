import assert from "node:assert/strict";
import type { AdminSession } from "../../../../packages/server/src/core/http/admin-session-context.ts";
import type { Hono as HonoApp } from "hono";

import { runIntegrationScenario } from "./integration-runtime.mts";

await runIntegrationScenario(async (runtime) => {
  const databasePools = runtime.databasePools;
  const database = {
    ...databasePools,
    ...(await import("../../../../packages/server/src/core/database/advisory-locks.ts"))
  };
  const { ensureSuperAdmin } =
    await import("../../../../packages/server/src/users/admin-bootstrap.ts");
  const bootstrapAccounts = await database.pool.query(
    "SELECT username, password_hash, role FROM admin_account ORDER BY username"
  );
  assert.equal(bootstrapAccounts.rows.length, 1);
  assert.equal(bootstrapAccounts.rows[0].username, "integration-admin");
  assert.equal(
    await ensureSuperAdmin({
      username: "replacement-admin",
      password: "ReplacementAdmin123!"
    }),
    false
  );
  assert.equal(await ensureSuperAdmin({}), false);
  assert.deepEqual(
    (
      await database.pool.query(
        "SELECT username, password_hash, role FROM admin_account ORDER BY username"
      )
    ).rows,
    bootstrapAccounts.rows,
    "bootstrap must preserve existing administrators and passwords"
  );
  const runtimeConfigStore =
    await import("../../../../packages/server/src/config/runtime-config-store.ts");
  const authRoutes = await import("../../../../packages/server/src/routes/auth.ts");
  const adminSession = await import("../../../../packages/server/src/users/admin-session.ts");
  const { adminSessionKey } =
    await import("../../../../packages/server/src/users/admin-session-key.ts");
  const httpResponses = await import("../../../../packages/server/src/core/http/responses.ts");
  const redisClient = await import("../../../../packages/server/src/core/redis/client.ts");
  const apiError = await import("../../../../packages/server/src/core/api-error.ts");
  const vocabCache = await import("../../../../packages/server/src/vocab/cache.ts");
  const authorMutations = await import("../../../../packages/server/src/vocab/authors/mutations.ts");
  const authorQuery = await import("../../../../packages/server/src/vocab/authors/query.ts");
  const adminVocabularyRoutes =
    await import("../../../../packages/server/src/routes/admin-vocabulary.ts");
  const { Hono } = await import("hono");
  const baselineRuntimeConfig = structuredClone(runtimeConfigStore.getRuntimeConfig());
  const authorAdminApi = "/api/admin";
  const authorRouteCsrf = "author-route-csrf";
  const vocabularyApp = new Hono<{ Variables: { session: AdminSession } }>();
  vocabularyApp.onError((error, context) => httpResponses.handleApiError(context, error));
  vocabularyApp.use(authorAdminApi + "/*", async (context, next) => {
    const role = context.req.header("x-test-role");
    if (role !== "super" && role !== "image") {
      throw new apiError.ApiError(401, "unauthorized", "Authentication required");
    }
    context.set("session", {
      id: "author-route-session",
      username: "route-admin",
      role,
      csrf: authorRouteCsrf
    });
    await next();
  });
  vocabularyApp.use(authorAdminApi + "/*", async (context, next) => {
    if (context.req.method !== "GET") {
      return adminSession.requireAdminCsrf(context, next);
    }
    await next();
  });
  adminVocabularyRoutes.registerAdminVocabularyRoutes(vocabularyApp as unknown as HonoApp);
  const authorRouteRequest = (
    path: string,
    {
      method = "GET",
      role,
      body
    }: { method?: string; role?: "super" | "image"; body?: unknown } = {}
  ) =>
    vocabularyApp.request(
      new Request("http://imageshow.test" + authorAdminApi + "/authors" + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(role
            ? {
                "x-test-role": role,
                "x-csrf-token": authorRouteCsrf
              }
            : {})
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
    );

  const unauthenticatedAuthors = await authorRouteRequest("");
  assert.equal(unauthenticatedAuthors.status, 401);
  assert.equal((await unauthenticatedAuthors.json()).code, "unauthorized");
  const createdBySuperResponse = await authorRouteRequest("", {
    method: "POST",
    role: "super",
    body: {
      slug: "identity-route-super",
      display_name: "Identity Super",
      link: "https://weibo.com/u/4444444444"
    }
  });
  assert.equal(
    createdBySuperResponse.status,
    200,
    await createdBySuperResponse.clone().text()
  );
  const createdBySuper = await createdBySuperResponse.json();
  assert.deepEqual(createdBySuper.item, {
    slug: "identity-route-super",
    sort_order: 1,
    display_name: "Identity Super",
    link: "https://weibo.com/u/4444444444",
    image_count: 0,
    derived_identity: { provider: "weibo", id: "4444444444" }
  });
  const createdByImageResponse = await authorRouteRequest("", {
    method: "POST",
    role: "image",
    body: {
      slug: "identity-route-image",
      display_name: "Identity Image",
      link: "https://example.com/author/image"
    }
  });
  assert.equal(
    createdByImageResponse.status,
    200,
    await createdByImageResponse.clone().text()
  );
  assert.equal((await createdByImageResponse.json()).item.derived_identity, null);

  const internalFieldAttempt = await authorRouteRequest("", {
    method: "POST",
    role: "image",
    body: {
      slug: "identity-route-internal-field",
      display_name: "Rejected",
      link: "https://weibo.com/u/6666666666",
      identity_provider: "weibo",
      identity_id: "6666666666"
    }
  });
  assert.equal(internalFieldAttempt.status, 400);

  const conflictingUpdate = await authorRouteRequest("/identity-route-image", {
    method: "POST",
    role: "image",
    body: {
      display_name: "Must Roll Back",
      link: "https://weibo.com/u/4444444444"
    }
  });
  const conflictingUpdateText = await conflictingUpdate.text();
  assert.equal(conflictingUpdate.status, 409);
  assert.match(conflictingUpdateText, /author_identity_exists/);
  assert.doesNotMatch(
    conflictingUpdateText,
    /identity_provider|identity_id|derived_identity|4444444444/
  );
  const unchangedAfterConflict = (
    await database.pool.query(
      "SELECT display_name, link, identity_provider, identity_id FROM author WHERE slug=$1",
      ["identity-route-image"]
    )
  ).rows[0];
  assert.deepEqual(unchangedAfterConflict, {
    display_name: "Identity Image",
    link: "https://example.com/author/image",
    identity_provider: null,
    identity_id: null
  });

  const clearedByImageResponse = await authorRouteRequest("/identity-route-super", {
    method: "POST",
    role: "image",
    body: {
      display_name: "Identity Super Cleared",
      link: "https://example.com/author/super"
    }
  });
  assert.equal(
    clearedByImageResponse.status,
    200,
    await clearedByImageResponse.clone().text()
  );
  assert.equal((await clearedByImageResponse.json()).item.derived_identity, null);
  const reboundBySuperResponse = await authorRouteRequest("/identity-route-image", {
    method: "POST",
    role: "super",
    body: {
      display_name: "Identity Image Rebound",
      link: "https://weibo.com/u/5555555555"
    }
  });
  assert.equal(
    reboundBySuperResponse.status,
    200,
    await reboundBySuperResponse.clone().text()
  );
  const reboundBySuper = await reboundBySuperResponse.json();
  assert.deepEqual(reboundBySuper.item.derived_identity, {
    provider: "weibo",
    id: "5555555555"
  });
  assert.equal(reboundBySuper.item.link, "https://weibo.com/u/5555555555");

  const resolvedAuthors = await authorQuery.resolveWeiboAuthorSlugs([
    "5555555555",
    "7777777777",
    "5555555555",
    "invalid"
  ]);
  assert.deepEqual([...resolvedAuthors], [["5555555555", "identity-route-image"]]);

  const adminAuthorListResponse = await authorRouteRequest("", { role: "image" });
  assert.equal(adminAuthorListResponse.status, 200);
  const adminAuthorList = await adminAuthorListResponse.json();
  assert.deepEqual(
    adminAuthorList.items.find((item: { slug: string }) => item.slug === "identity-route-image")
      .derived_identity,
    { provider: "weibo", id: "5555555555" }
  );
  const adminAuthorJson = JSON.stringify(adminAuthorList);
  assert.doesNotMatch(adminAuthorJson, /identity_provider|identity_id/);
  const publicAuthorVocabulary = await vocabCache.getAuthorVocab();
  const ingestionVocabulary = await vocabCache.getIngestionVocabulary();
  for (const value of [publicAuthorVocabulary, ingestionVocabulary]) {
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(
      serialized,
      /identity_provider|identity_id|derived_identity/
    );
  }
  await authorMutations.deleteAuthor("identity-route-super");
  await authorMutations.deleteAuthor("identity-route-image");
  const slidingSessionConfig = structuredClone(baselineRuntimeConfig);
  slidingSessionConfig.security.session_ttl_seconds = 360;
  slidingSessionConfig.altcha.enabled = false;
  await runtimeConfigStore.replaceRuntimeConfig(slidingSessionConfig);
  const authApp = new Hono();
  authApp.onError((error, context) => httpResponses.handleApiError(context, error));
  authRoutes.registerPublicAuthRoutes(authApp);
  const loginRequest = (username: string, password: string) =>
    authApp.request(
      new Request("http://imageshow.test/api/admin/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "imageshow.test",
          origin: "http://imageshow.test"
        },
        body: JSON.stringify({ username, password })
      })
    );
  const { logger } = await import("../../../../packages/server/src/core/logger.ts");
  // A rejected login is logged with the account name only when the account
  // exists, so a password typed into the name field stays out of the log.
  const loginFailures: [string, unknown][] = [];
  const originalLoginWarn = logger.warn;
  logger.warn = (message, context) => {
    loginFailures.push([message, context]);
  };
  try {
    for (const username of ["integration-admin", "IntegrationAdmin123!"]) {
      const rejected = await loginRequest(username, "wrong-integration-password");
      assert.equal(rejected.status, 401, await rejected.clone().text());
    }
  } finally {
    logger.warn = originalLoginWarn;
  }
  const loggedFailures = loginFailures.filter(([message]) => message === "admin_login_failed");
  assert.deepEqual(
    loggedFailures.map(([, context]) => {
      const { reason, username } = context as { reason: string; username: string | null };
      return [reason, username];
    }),
    [["invalid_credentials", "integration-admin"], ["invalid_credentials", null]]
  );
  assert.doesNotMatch(JSON.stringify(loggedFailures), /wrong-integration-password|IntegrationAdmin123!/);
  const loginResponse = await loginRequest("integration-admin", "IntegrationAdmin123!");
  assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
  const loginCookie = loginResponse.headers.get("set-cookie") ?? "";
  const sessionId = /imageshow_session=([^;]+)/u.exec(loginCookie)?.[1];
  assert.ok(sessionId);
  assert.match(loginCookie, /Max-Age=360/u);
  const slidingSessionKey = adminSessionKey(sessionId);
  const initialSessionTtl = await redisClient.redis.ttl(slidingSessionKey);
  assert.ok(initialSessionTtl > 350 && initialSessionTtl <= 360);

  const ordinaryAdminApp = new Hono();
  ordinaryAdminApp.get("/ordinary-admin-request", adminSession.requireAdminSession, (context) =>
    context.json({ ok: true })
  );
  assert.equal(await redisClient.redis.expire(slidingSessionKey, 60), 1);
  const ordinaryResponse = await ordinaryAdminApp.request(
    new Request("http://imageshow.test/ordinary-admin-request", {
      headers: { cookie: "imageshow_session=" + sessionId }
    })
  );
  assert.equal(ordinaryResponse.status, 200);
  assert.equal(ordinaryResponse.headers.get("set-cookie"), null);
  const ordinaryRequestTtl = await redisClient.redis.ttl(slidingSessionKey);
  assert.ok(ordinaryRequestTtl > 55 && ordinaryRequestTtl <= 60);

  const authMe = () =>
    authApp.request(
      new Request("http://imageshow.test/api/admin/auth/me", {
        headers: { cookie: "imageshow_session=" + sessionId }
      })
    );
  const renewedResponse = await authMe();
  assert.equal(renewedResponse.status, 200, await renewedResponse.clone().text());
  assert.equal((await renewedResponse.clone().json()).authenticated, true);
  assert.match(renewedResponse.headers.get("set-cookie") ?? "", /Max-Age=360/u);
  const renewedSessionTtl = await redisClient.redis.ttl(slidingSessionKey);
  assert.ok(renewedSessionTtl > 350 && renewedSessionTtl <= 360);

  const hotSessionConfig = structuredClone(slidingSessionConfig);
  hotSessionConfig.security.session_ttl_seconds = 480;
  await runtimeConfigStore.replaceRuntimeConfig(hotSessionConfig);
  assert.equal(await redisClient.redis.expire(slidingSessionKey, 60), 1);
  const hotRenewalResponse = await authMe();
  assert.equal(hotRenewalResponse.status, 200);
  assert.match(
    hotRenewalResponse.headers.get("set-cookie") ?? "",
    /Max-Age=480/u
  );
  const hotRenewalTtl = await redisClient.redis.ttl(slidingSessionKey);
  assert.ok(hotRenewalTtl > 470 && hotRenewalTtl <= 480);

  const preferenceRoutes =
    await import("../../../../packages/server/src/routes/admin-preferences.ts");
  const preferenceStore = await import("../../../../packages/server/src/users/preferences.ts");
  const preferenceApp = new Hono();
  preferenceApp.onError((error, context) => httpResponses.handleApiError(context, error));
  preferenceApp.use("/api/admin/*", adminSession.requireAdminSession);
  preferenceApp.use("/api/admin/*", async (context, next) => {
    if (context.req.method !== "GET") return adminSession.requireAdminCsrf(context, next);
    await next();
  });
  preferenceRoutes.registerAdminPreferenceRoutes(preferenceApp);
  const csrf = (await renewedResponse.json()).csrf_token;
  const { createHttpApp } = await import("../../../../packages/server/src/http-app.ts");
  const fullApp = createHttpApp({
    businessGateIsOpen: () => true,
    requireRedis: async () => undefined
  });
  const auditEntries: string[] = [];
  const originalInfo = logger.info;
  const originalWarn = logger.warn;
  logger.info = (message) => {
    auditEntries.push(message);
  };
  logger.warn = (message) => {
    auditEntries.push(message);
  };
  const snapshotId = "00000000-0000-7000-8000-000000000633";
  const host = runtimeConfigStore.getRuntimeConfig().site.domain || "imageshow.test";
  const settingsResponse = await fullApp.request(`http://${host}/api/admin/settings`, {
    headers: { host, cookie: "imageshow_session=" + sessionId }
  });
  assert.equal(settingsResponse.status, 200);
  assert.match(settingsResponse.headers.get("cache-control") ?? "", /private/);
  const settingsEtag = settingsResponse.headers.get("etag");
  assert.ok(settingsEtag);
  for (const authenticated of [true, false]) {
    const response = await fullApp.request(`http://${host}/api/admin/settings`, {
      headers: {
        host,
        "if-none-match": settingsEtag,
        ...(authenticated ? { cookie: "imageshow_session=" + sessionId } : {})
      }
    });
    assert.equal(
      response.status,
      authenticated ? 304 : 401,
      "settings cache validation remains behind session authorization"
    );
  }
  const imageRequest = (path: string, body: unknown, token = csrf) =>
    fullApp.request(`http://${host}/api/admin/images/${path}`, {
      method: "POST",
      headers: {
        host,
        "content-type": "application/json",
        cookie: "imageshow_session=" + sessionId,
        "x-csrf-token": token
      },
      body: JSON.stringify(body)
    });
  try {
    const snapshot = await imageRequest("snapshot", { ids: [snapshotId] });
    assert.equal(snapshot.status, 200, await snapshot.clone().text());
    assert.deepEqual((await snapshot.json()).items, []);
    assert.equal((await imageRequest("snapshot", { ids: [snapshotId] }, "wrong")).status, 403);
    assert.deepEqual(auditEntries, [], "只读图片快照保留鉴权及 CSRF，但不记作写操作");
    const mutation = await imageRequest("update", {
      items: [{ id: snapshotId, title: "missing" }]
    });
    assert.equal(mutation.status, 200, await mutation.clone().text());
    assert.equal(auditEntries.filter((message) => message === "admin action").length, 1);
  } finally {
    logger.info = originalInfo;
    logger.warn = originalWarn;
  }
  const initialAdmin = { cookie: "imageshow_session=" + sessionId, csrf };
  const rolePassword = "RoleManagement123!";
  const signIn = async (username: string, password: string) => {
    const response = await loginRequest(username, password);
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    return { cookie, csrf: (await response.json()).csrf_token as string };
  };
  const accountRequest = async (
    actor: typeof initialAdmin, path: string, expectedStatus: number, body?: unknown
  ) => {
    const response = await fullApp.request(`http://${host}/api/admin/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { host, cookie: actor.cookie, "x-csrf-token": actor.csrf, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(response.status, expectedStatus, await response.clone().text());
    return response;
  };
  const siteAccount = { username: "site-manager", role: "admin", password: rolePassword };
  const imageAccount = { username: "image-manager", role: "image", password: rolePassword };
  await accountRequest(initialAdmin, "users", 400, { ...siteAccount, role: "super" });
  await accountRequest(initialAdmin, "users", 200, siteAccount);
  await accountRequest(initialAdmin, "users/integration-admin/delete", 403, {});
  const manager = await signIn(siteAccount.username, rolePassword);
  const superList = await (await accountRequest(initialAdmin, "users", 200)).json();
  const managerList = await (await accountRequest(manager, "users", 200)).json();
  assert.ok(superList.items.some((user: { role: string }) => user.role === "super"));
  assert.deepEqual(managerList.items, superList.items.filter((user: { role: string }) => user.role !== "super"));
  assert.equal((await (await accountRequest(manager, "auth/me", 200)).json()).role, "admin");
  await accountRequest(manager, "settings/runtime", 200);
  await accountRequest(manager, "users", 403, { ...siteAccount, username: "another-manager" });
  for (const name of ["integration-admin", siteAccount.username]) {
    await accountRequest(manager, `users/${name}/password`, 403, { password: rolePassword });
    await accountRequest(manager, `users/${name}/delete`, 403, {});
  }
  await accountRequest(manager, "users", 200, imageAccount);
  const imageManager = await signIn(imageAccount.username, rolePassword);
  await accountRequest(imageManager, "settings/runtime", 403);
  await accountRequest(imageManager, "users", 403);
  await accountRequest(imageManager, "users", 403, { ...imageAccount, username: "another-image" });
  const newPassword = "UpdatedRolePassword123!";
  await accountRequest(manager, "users/image-manager/password", 200, { password: newPassword });
  await accountRequest(manager, "users/image-manager/delete", 200, {});
  await accountRequest(initialAdmin, "users/site-manager/password", 200, { password: newPassword });
  await accountRequest(manager, "settings/runtime", 401);
  const updatedManager = await signIn(siteAccount.username, newPassword);
  await accountRequest(initialAdmin, "users/site-manager/delete", 200, {});
  await accountRequest(updatedManager, "settings/runtime", 401);

  const preferenceRequest = (body?: unknown, authenticated = true, csrfToken = csrf) =>
    preferenceApp.request("http://imageshow.test/api/admin/preferences", {
      method: body === undefined ? "GET" : "PATCH",
      headers: {
        "content-type": "application/json",
        ...(authenticated ? { cookie: "imageshow_session=" + sessionId } : {}),
        "x-csrf-token": csrfToken
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  assert.equal((await preferenceRequest(undefined, false)).status, 401);
  assert.equal(
    (await preferenceRequest({ image_sort_order: "oldest" }, true, "wrong")).status,
    403
  );
  for (const body of [
    { image_sort_by: "updated_at" },
    { image_sort_order: "random" },
    { image_thumbnail_fit: "stretch" },
    { theme_view_mode: "grid" },
    { tag_view_mode: "grid" },
    { author_view_mode: "grid" },
    { image_sort_by: "image_time", username: "someone-else" },
    {}
  ])
    assert.equal((await preferenceRequest(body)).status, 400);
  await database.pool.query(
    "INSERT INTO admin_account(username, password_hash, role) " +
      "SELECT 'preference-peer', password_hash, 'image' FROM admin_account WHERE username='integration-admin'"
  );
  await Promise.all([
    preferenceStore.updateAdminPreferences("integration-admin", { color_scheme: "dark" }),
    preferenceStore.updateAdminPreferences("integration-admin", { image_sort_by: "created_at" }),
    preferenceStore.updateAdminPreferences("integration-admin", { image_sort_order: "oldest" })
  ]);
  assert.deepEqual(await preferenceStore.readAdminPreferences("integration-admin"), {
    color_scheme: "dark",
    image_sort_by: "created_at",
    image_sort_order: "oldest"
  });
  for (const image_sort_by of ["image_time", "created_at"] as const) {
    for (const image_sort_order of ["latest", "oldest"] as const) {
      const response = await preferenceRequest({ image_sort_by, image_sort_order });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).preferences, {
        color_scheme: "dark",
        image_sort_by,
        image_sort_order
      });
    }
  }
  assert.deepEqual(await preferenceStore.readAdminPreferences("preference-peer"), {});
  for (const image_thumbnail_fit of ["cover", "contain"] as const) {
    for (const view of ["card", "list"] as const) {
      const patch = { image_thumbnail_fit, theme_view_mode: view, tag_view_mode: view === "card" ? "list" : "card", author_view_mode: view, group_view_mode: view };
      const response = await preferenceRequest(patch);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).preferences, {
        color_scheme: "dark", image_sort_by: "created_at", image_sort_order: "oldest", ...patch
      });
      assert.deepEqual(await preferenceStore.readAdminPreferences("preference-peer"), {});
    }
  }
  const savedPreferences = await preferenceRequest();
  const authWithPreferences = await authMe();
  const authPayload = await authWithPreferences.json();
  assert.deepEqual(authPayload.preferences, (await savedPreferences.json()).preferences);
  assert.equal(authPayload.preferences_etag, savedPreferences.headers.get("etag"));
  const unchangedPreferences = await preferenceApp.request(
    "http://imageshow.test/api/admin/preferences",
    {
      headers: {
        cookie: "imageshow_session=" + sessionId,
        "if-none-match": authPayload.preferences_etag
      }
    }
  );
  assert.equal(unchangedPreferences.status, 304);
  await database.pool.query("DELETE FROM admin_account WHERE username='preference-peer'");

  assert.equal(await redisClient.redis.del(slidingSessionKey), 1);
  const expiredProbeResponse = await authMe();
  assert.equal(expiredProbeResponse.status, 200);
  assert.equal((await expiredProbeResponse.clone().json()).authenticated, false);
  assert.equal(expiredProbeResponse.headers.get("set-cookie"), null);
  assert.equal(await redisClient.redis.exists(slidingSessionKey), 0);
  await runtimeConfigStore.replaceRuntimeConfig(baselineRuntimeConfig);
});
