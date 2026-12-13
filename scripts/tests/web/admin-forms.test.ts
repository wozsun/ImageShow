import "../support/web-environment.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  type ImageUpdateResponseDto,
  type IngestionVocabularyDto,
  type RuntimeConfig
} from "../../../packages/shared/src/browser.ts";
import type { StorageBackendAdminDto } from "@imageshow/shared/browser";
import type { VocabularyColumnId } from "../../../packages/web/src/pages/admin/vocabulary/VocabularyAdminItem.tsx";
import { ApiClientError } from "../../../packages/web/src/lib/api/client.ts";
import { invalidateImageDataAfterMetadataSave } from "../../../packages/web/src/lib/api/query-invalidation.ts";
import { queryKeys } from "../../../packages/web/src/lib/api/query-keys.ts";
import {
  imageMetadataCardSaveState,
  changedMetadataUpdate,
  createImageMetadataSaveReport,
  createImageMetadataSession,
  fieldsChangedFor,
  reconcileImageMetadataSession,
  type ImageMetadataSaveAttempt
} from "../../../packages/web/src/components/image/editor/image-metadata-session.ts";
import {
  imageTrashIdsNeedingSnapshot,
  pruneImageMetadataSessionAfterTrash,
  reconcileImageEditorTrash
} from "../../../packages/web/src/components/image/editor/image-editor-trash.ts";
import {
  storageBackendAfterDeleteRejection,
  storageBackendDeletionReasons
} from "../../../packages/web/src/pages/admin/storage/storage-backend-deletion-policy.ts";
import {
  storageBackendEditConfigPatch,
  storageBackendS3AfterSuccessfulSave,
  storageBackendS3FormSettings
} from "../../../packages/web/src/pages/admin/storage/storage-backend-form.ts";
import { storageMaintenancePreview } from "../../../packages/web/src/pages/admin/storage/storage-maintenance-preview.ts";
import {
  chipStripScrollAvailability,
  chipStripScrollContentMetrics,
  chipStripScrollItemMetrics,
  chipStripScrollNavigationTarget,
  chipStripVerticalWheelPixels,
  chipStripWheelScrollTarget
} from "../../../packages/web/src/lib/ui/chip-strip-scroll.ts";
import { TagInput } from "../../../packages/web/src/components/form/TagInput.tsx";
import {
  editableImage,
  createConfigStreamHarness
} from "../support/web-test-context.ts";
import {
  dispatchDomEvent,
  inputText
} from "../support/dom-events.ts";
import { installControlledClock } from "../support/controlled-clock.ts";
import { installProperties } from "../support/property-descriptors.ts";
import { settleReactUntil } from "../support/polling.ts";

function imageUpdateResponse(
  updatedIds: string[],
  failedIds: string[] = []
): ImageUpdateResponseDto {
  return {
    updated: updatedIds.length,
    failed: failedIds.length,
    results: [
      ...updatedIds.map((id) => ({ id, status: "updated" as const })),
      ...failedIds.map((id) => ({
        id,
        status: "failed" as const,
        code: "update_failed",
        message: "failed"
      }))
    ]
  };
}

test("[Web/后台表单] 存储维护预览按三档对象区分恢复候选、可清理与受阻项", () => {
  assert.deepEqual(
    storageMaintenancePreview({
      missing_objects: [
        { id: "00000000-0000-7000-8000-000000000001", prefix: "large", backend: "local", namespace: "local" },
        { id: "00000000-0000-7000-8000-000000000001", prefix: "medium", backend: "local", namespace: "local" },
        { id: "00000000-0000-7000-8000-000000000001", prefix: "small", backend: "local", namespace: "local" },
        { id: "00000000-0000-7000-8000-000000000002", prefix: "medium", backend: "archive", namespace: "archive" },
        { id: "00000000-0000-7000-8000-000000000003", prefix: "small", backend: "broken-alias", namespace: "shared" }
      ],
      orphan_objects: [
        { key: "01/00000000-0000-7000-8000-000000000101.webp", prefix: "large", backend: "local", namespace: "local" },
        { key: "02/00000000-0000-7000-8000-000000000102.webp", prefix: "medium", backend: "working-alias", namespace: "shared" },
        { key: "03/00000000-0000-7000-8000-000000000103.webp", prefix: "small", backend: "archive", namespace: "archive" }
      ],
      incomplete_listings: [
        { backend: "archive", namespace: "archive", prefix: "large" },
        { backend: "archive", namespace: "archive", prefix: "small" }
      ],
      unavailable_backends: [
        {
          backend: "offline",
          namespace: "offline",
          blocks_maintenance: true
        },
        {
          backend: "broken-alias",
          namespace: "shared",
          blocks_maintenance: false
        }
      ]
    }),
    {
      recovery_candidates: 3,
      missing_objects: 5,
      removable_objects: 2,
      blocked_namespaces: 2,
      unavailable_logical_backends: 1,
      blocked_items: 3,
      preview_items: 5
    }
  );
  assert.equal(storageMaintenancePreview({ missing_objects: [] }), null);
});
test("[Web/后台表单] 站点配置与后台认证初始失败真实挂载保持 bootstrap 反馈语义", async () => {
  const { window, document } = parseHTML(
    "<!doctype html><html data-ui-context=bootstrap data-color-scheme=dark>" +
      "<head><meta name=color-scheme content=dark>" +
      "<meta name=theme-color content=#070b15></head>" +
      "<body><div id=root></div></body></html>"
  );
  const React = await import("react");
  const localStorageValues = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => {
      localStorageValues.set(key, value);
    },
    removeItem: (key: string) => {
      localStorageValues.delete(key);
    }
  };
  const getComputedStyle = () => ({
    backgroundColor: "rgb(7, 11, 21)",
    getPropertyValue: (name: string) => (name === "--color-browser-canvas" ? "#070b15" : "")
  });
  let scenario: "site-config" | "admin-auth" | "public-auth-401" = "site-config";
  const requestedPaths: string[] = [];
  const siteConfig = {
    site: {
      header_name: "ImageShow",
      title: "独立网页标题",
      icon: "/assets/brand/favicon.svg",
      description: "自定义站点描述",
      root: "home",
      home: {
        enabled: true,
        browse_target: "gallery",
        background: "",
        banner_label: "",
        banner_title: ""
      },
      show: {
        enabled: true,
        mode: "waterfall",
        density: "balanced",
        drift_speed: 28,
        order: "random"
      },
      gallery: {
        enabled: true,
        order: "latest"
      }
    },
    embed: { enabled: false }
  };
  const fetchStub = async (input: RequestInfo | URL) => {
    const path = String(input);
    requestedPaths.push(path);
    if (path === "/api/site-config" && scenario === "admin-auth") {
      return new Response(JSON.stringify(siteConfig), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error: scenario === "site-config"
          ? "site config unavailable"
          : "auth unavailable"
      }),
      {
        status: scenario === "public-auth-401" ? 401 : 503,
        headers: { "content-type": "application/json" }
      }
    );
  };
  const installedGlobals = {
    window,
    self: window,
    document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    EventTarget: window.EventTarget,
    MutationObserver: window.MutationObserver,
    getComputedStyle,
    localStorage,
    location: new URL("https://img.example/admin"),
    fetch: fetchStub,
    React,
    IS_REACT_ACT_ENVIRONMENT: true
  };
  const restoreGlobals = installProperties(globalThis, installedGlobals);

  try {
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { MemoryRouter } = await import("react-router");
    const { AppRoutes } = await import("../../../packages/web/src/AppRoutes.tsx");
    const { SiteHead } = await import("../../../packages/web/src/components/layout/SiteHead.tsx");
    const { AdminShell } =
      await import("../../../packages/web/src/pages/admin/shell/AdminShell.tsx");
    const { AuthSessionProvider, prefetchAuthSession, useAuthSessionQuery } =
      await import("../../../packages/web/src/hooks/useAuthSession.tsx");
    const container = document.getElementById("root");
    assert.ok(container);

    const renderFailure = async (
      path: "/" | "/admin",
      content: React.ReactNode
    ) => {
      document.documentElement.dataset.uiContext = "bootstrap";
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } }
      });
      const root = createRoot(container);
      await React.act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client },
            React.createElement(
              MemoryRouter,
              { initialEntries: [path] },
              React.createElement(
                AuthSessionProvider,
                null,
                content
              )
            )
          )
        );
      });
      await settleReactUntil(
        () => Boolean(container.querySelector('[role="alert"]')),
        `${path} route load failure did not render an alert`
      );
      const alert = container.querySelector('[role="alert"]');
      assert.ok(alert);
      assert.match(alert.closest(".query-error-state")?.className ?? "", /\bcenter\b/);
      assert.match(alert.textContent ?? "", /加载失败，请稍后重试/);
      assert.equal(document.documentElement.dataset.uiContext, "bootstrap");
      await React.act(async () => root.unmount());
      client.clear();
    };

    await renderFailure(
      "/",
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SiteHead),
        React.createElement(AppRoutes)
      )
    );
    assert.deepEqual(requestedPaths, ["/api/site-config"]);

    requestedPaths.length = 0;
    scenario = "admin-auth";
    await renderFailure(
      "/admin",
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SiteHead),
        React.createElement(AdminShell, { siteHeaderName: siteConfig.site.header_name })
      )
    );
    assert.deepEqual(
      requestedPaths.sort(),
      ["/api/admin/auth/me", "/api/site-config"]
    );
    assert.equal(
      document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content,
      "自定义站点描述"
    );
    assert.equal(document.title, "独立网页标题");

    requestedPaths.length = 0;
    siteConfig.site.header_name = "站点名称回退";
    siteConfig.site.title = "更新后的网页标题";
    siteConfig.site.description = "服务端投影后的描述";
    await renderFailure(
      "/admin",
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SiteHead),
        React.createElement(AdminShell, { siteHeaderName: siteConfig.site.header_name })
      )
    );
    assert.deepEqual(
      requestedPaths.sort(),
      ["/api/admin/auth/me", "/api/site-config"]
    );
    assert.equal(
      document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content,
      "服务端投影后的描述"
    );
    assert.equal(document.title, "更新后的网页标题");

    requestedPaths.length = 0;
    scenario = "public-auth-401";
    localStorage.setItem("site_session_hint", "1");
    const authClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    });
    const authRoot = createRoot(container);
    function PublicAuthProbe() {
      const query = useAuthSessionQuery();
      return React.createElement(
        "span",
        { "data-auth-probe": true },
        query.isError ? "failed" : "pending"
      );
    }
    await React.act(async () => {
      authRoot.render(
        React.createElement(
          QueryClientProvider,
          { client: authClient },
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/"] },
            React.createElement(
              AuthSessionProvider,
              null,
              React.createElement(PublicAuthProbe)
            )
          )
        )
      );
    });
    await settleReactUntil(
      () => container.textContent === "failed",
      "public auth probe did not report the failed session query"
    );
    assert.deepEqual(requestedPaths, ["/api/admin/auth/me"]);
    assert.equal(localStorage.getItem("site_session_hint"), null);
    await React.act(async () => authRoot.unmount());
    authClient.clear();

    // A public page's provider joins the startup session read in flight, so
    // that read retries like the provider's own.
    scenario = "admin-auth";
    localStorage.setItem("site_session_hint", "1");
    const retryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } }
    });
    requestedPaths.length = 0;
    assert.equal(await prefetchAuthSession(retryClient, "/gallery"), undefined);
    assert.deepEqual(requestedPaths, ["/api/admin/auth/me", "/api/admin/auth/me"]);
    retryClient.clear();
  } finally {
    restoreGlobals();
  }
});
for (const itemCount of [1, 3]) {
  test(`[Web/后台表单] 图片元数据会话以同一契约处理 ${itemCount} 项`, () => {
    const ids = Array.from({ length: itemCount }, (_, index) => `image-${index}`);
    let state = createImageMetadataSession(ids.map((id) => editableImage(id)));
    state = {
      ...state,
      drafts: Object.fromEntries(
        ids.map((id) => [
          id,
          { ...state.drafts[id]!, title: `${id}-saved` }
        ])
      )
    };
    const updates = ids.map((id, index) =>
      changedMetadataUpdate(
        state.baselineItems[index]!,
        state.drafts[id]!,
        fieldsChangedFor(state.baselineItems[index]!, state.drafts[id]!)
      )
    );
    assert.deepEqual(
      updates,
      ids.map((id) => ({
        id,
        title: `${id}-saved`
      }))
    );

    const attempt: ImageMetadataSaveAttempt = {
      activeIds: ids,
      items: updates,
      response: imageUpdateResponse(ids)
    };
    const authority = ids.map((id) =>
      editableImage(id, {
        title: `${id}-saved`
      })
    );
    const report = createImageMetadataSaveReport(attempt, authority);
    const next = reconcileImageMetadataSession(state, attempt, authority);
    assert.deepEqual(
      { updated: report.updated, failed: report.failed },
      { updated: itemCount, failed: 0 }
    );
    assert.equal(report.responseReceived, true);
    for (const id of ids) {
      assert.equal(imageMetadataCardSaveState(report, id), "saved");
      assert.equal(
        fieldsChangedFor(
          authority.find((item) => item.id === id)!,
          next.drafts[id]!
        ).title,
        false
      );
    }

    const pendingWithResponse = createImageMetadataSaveReport(attempt, null);
    assert.equal(pendingWithResponse.responseReceived, true);
    for (const id of ids) {
      assert.equal(imageMetadataCardSaveState(
        pendingWithResponse,
        id
      ), "pending");
    }

    const unknownAttempt: ImageMetadataSaveAttempt = {
      ...attempt,
      response: null
    };
    const pendingWithoutResponse = createImageMetadataSaveReport(
      unknownAttempt,
      null
    );
    const confirmedWithoutResponse = createImageMetadataSaveReport(
      unknownAttempt,
      authority
    );
    assert.equal(pendingWithoutResponse.responseReceived, false);
    assert.equal(confirmedWithoutResponse.responseReceived, false);
    for (const id of ids) {
      assert.equal(imageMetadataCardSaveState(
        pendingWithoutResponse,
        id
      ), "pending");
      assert.equal(imageMetadataCardSaveState(
        confirmedWithoutResponse,
        id
      ), "saved");
    }
  });
}
test("[Web/后台表单] 普通主题和作者 slug 保留原值并可显式清空", () => {
  const id = "slug-image";
  const item = editableImage(id, { theme: "none", author: "none" });
  let state = createImageMetadataSession([item]);
  const draft = state.drafts[id]!;
  assert.equal(draft.theme, "none");
  assert.equal(draft.author, "none");
  assert.deepEqual(changedMetadataUpdate(item, draft, fieldsChangedFor(item, draft)), { id });

  const cleared = { ...draft, theme: null, author: null };
  const update = changedMetadataUpdate(item, cleared, fieldsChangedFor(item, cleared));
  assert.deepEqual(update, { id, theme: null, author: null });
  const attempt: ImageMetadataSaveAttempt = {
    activeIds: [id],
    items: [update],
    response: null
  };
  const authority = [editableImage(id, { theme: null, author: null })];
  state = reconcileImageMetadataSession(
    { ...state, drafts: { [id]: cleared } },
    attempt,
    authority
  );
  const saved = state.drafts[id]!;
  assert.equal(saved.theme, null);
  assert.equal(saved.author, null);
  assert.deepEqual(
    changedMetadataUpdate(authority[0]!, saved, fieldsChangedFor(authority[0]!, saved)),
    { id }
  );
});

test("[Web/后台表单] 可空来源可添加和清空，权威回读收敛草稿及丢失回执", () => {
  const id = "source-image";
  let state = createImageMetadataSession([editableImage(id, { source: null })]);
  assert.equal(state.drafts[id]!.source, "");
  assert.equal(fieldsChangedFor(state.baselineItems[0]!, state.drafts[id]!).source, false);

  for (const source of ["https://source.example.com/post", ""]) {
    state = {
      ...state,
      drafts: { [id]: { ...state.drafts[id]!, source } }
    };
    const changes = fieldsChangedFor(state.baselineItems[0]!, state.drafts[id]!);
    assert.equal(changes.source, true);
    const update = changedMetadataUpdate(state.baselineItems[0]!, state.drafts[id]!, changes);
    assert.deepEqual(update, { id, source });
    const attempt: ImageMetadataSaveAttempt = {
      activeIds: [id],
      items: [update],
      response: null
    };
    const authority = [editableImage(id, { source: source || null })];
    const report = createImageMetadataSaveReport(attempt, authority);
    assert.equal(imageMetadataCardSaveState(report, id), "saved");
    state = reconcileImageMetadataSession(state, attempt, authority);
    assert.equal(state.drafts[id]!.source, source);
    assert.equal(fieldsChangedFor(state.baselineItems[0]!, state.drafts[id]!).source, false);
  }
});
for (const { field, raw, saved } of [
  { field: "title", raw: "  New title  ", saved: "New title" },
  { field: "title", raw: " \t ", saved: "" },
  {
    field: "description",
    raw: "\n  First line\n  Second line  \n",
    saved: "First line\n  Second line"
  },
  { field: "source", raw: "  example.com/post  ", saved: "https://example.com/post" },
  {
    field: "original",
    raw: "\nhttps://example.com/photo.jpg  ",
    saved: "https://example.com/photo.jpg"
  }
] as const) {
  test(`[Web/后台表单] 丢失回执按规范值确认文本且保留后续原始草稿 / ${field} / ${JSON.stringify(raw)}`, () => {
    const id = "normalized-save";
    const item = editableImage(id, { [field]: "before" });
    const state = createImageMetadataSession([item]);
    state.drafts[id]![field] = raw;
    const update = changedMetadataUpdate(
      item,
      state.drafts[id]!,
      fieldsChangedFor(item, state.drafts[id]!)
    );
    assert.equal(update[field], raw, "保存意图必须保留原始输入");
    const attempt: ImageMetadataSaveAttempt = { activeIds: [id], items: [update], response: null };
    const authority = [editableImage(id, { [field]: saved })];
    const report = createImageMetadataSaveReport(attempt, authority);
    assert.equal(imageMetadataCardSaveState(report, id), "saved");
    const confirmed = reconcileImageMetadataSession(state, attempt, authority);
    assert.equal(confirmed.drafts[id]![field], saved);
    assert.equal(fieldsChangedFor(authority[0]!, confirmed.drafts[id]!)[field], false);

    for (const subsequent of [raw + " ", "later input"]) {
      const edited = { ...state, drafts: { [id]: { ...state.drafts[id]!, [field]: subsequent } } };
      const preserved = reconcileImageMetadataSession(edited, attempt, authority);
      assert.equal(preserved.drafts[id]![field], subsequent, "即使规范值相同也不能覆盖后续新输入");
    }
    const withAuto: ImageMetadataSaveAttempt = {
      ...attempt,
      items: [{ ...update, brightness: "auto" }]
    };
    state.drafts[id]!.brightness = "auto";
    assert.equal(
      imageMetadataCardSaveState(createImageMetadataSaveReport(withAuto, authority), id),
      "failed"
    );
    const autoState = reconcileImageMetadataSession(state, withAuto, authority);
    assert.equal(autoState.drafts[id]![field], saved);
    assert.equal(autoState.drafts[id]!.brightness, "auto");
  });
}

test("[Web/后台表单] 图片元数据部分失败保留对应卡片草稿", () => {
  let state = createImageMetadataSession([
    editableImage("a"),
    editableImage("b")
  ]);
  state = {
    ...state,
    drafts: {
      a: { ...state.drafts.a!, title: "a-saved" },
      b: { ...state.drafts.b!, title: "b-retry", tags: ["landed"] }
    }
  };
  const attempt: ImageMetadataSaveAttempt = {
    activeIds: ["a", "b"],
    items: [
      { id: "a", title: "a-saved" },
      { id: "b", title: "b-retry", tags: ["landed"] }
    ],
    response: imageUpdateResponse(["a"], ["b"])
  };
  const authority = [
    editableImage("a", { title: "a-saved" }),
    editableImage("b", { tags: ["landed"] })
  ];
  const report = createImageMetadataSaveReport(attempt, authority);
  const next = reconcileImageMetadataSession(state, attempt, authority);
  assert.equal(imageMetadataCardSaveState(report, "a"), "saved");
  assert.equal(imageMetadataCardSaveState(report, "b"), "failed");
  assert.equal(fieldsChangedFor(authority[0]!, next.drafts.a!).title, false);
  assert.equal(fieldsChangedFor(authority[1]!, next.drafts.b!).title, true);
  assert.equal(fieldsChangedFor(authority[1]!, next.drafts.b!).tags, false);
});
test("[Web/后台表单] 图片编辑器 trash 以逐项结果和权威回读收敛成员", () => {
  const requestedIds = ["A", "b", "c"];
  const response = {
    requested: 3,
    // 聚合计数即使与逐项结果矛盾也不能成为成功依据。
    trashed: 3,
    ignored: 0,
    results: [
      { id: "a", status: "trashed" as const },
      { id: "b", status: "ignored" as const },
      { id: "outside", status: "trashed" as const }
    ]
  };
  assert.deepEqual(
    imageTrashIdsNeedingSnapshot(requestedIds, response),
    ["b", "c"]
  );
  const reconciled = reconcileImageEditorTrash(
    requestedIds,
    response,
    [editableImage("B")]
  );
  assert.deepEqual(reconciled, {
    trashedIds: ["A", "c"],
    editableIds: ["b"],
    unknownIds: []
  });

  const responseLost = reconcileImageEditorTrash(
    requestedIds,
    null,
    [editableImage("A")]
  );
  assert.deepEqual(responseLost, {
    trashedIds: ["b", "c"],
    editableIds: ["A"],
    unknownIds: []
  });
  assert.deepEqual(reconcileImageEditorTrash(requestedIds, null, null), {
    trashedIds: [],
    editableIds: [],
    unknownIds: requestedIds
  });

  const session = createImageMetadataSession(requestedIds.map((id) => editableImage(id)));
  assert.deepEqual(pruneImageMetadataSessionAfterTrash(session, ["a", "C"]), {
    activeIds: ["b"],
    baselineItems: [editableImage("b")],
    drafts: { b: session.drafts.b }
  });
});
test("[Web/后台表单] 存储删除反馈以服务端权威结果收口", () => {
  const backend = {
    slug: "archive",
    sort_order: -1,
    display_name: "Archive",
    enabled: true,
    is_default: false,
    type: "local",
    public_base_url: "",
    image_count: 3,
    ingestion_session_count: 0,
    cleanup_job_count: 0,
    failed_cleanup_job_count: 0,
    exhausted_cleanup_job_count: 0,
    deletion: { action: "migrate", blockers: ["images"] }
  } satisfies StorageBackendAdminDto;
  assert.deepEqual(storageBackendDeletionReasons(backend), [
    "仍有 3 张图片使用该后端；请先迁移这些图片。"
  ]);
  const rejected = storageBackendAfterDeleteRejection(
    backend,
    new ApiClientError("后端仍在使用", 409, "storage_backend_in_use", {
      image_count: 0,
      ingestion_session_count: 2,
      cleanup_job_count: 1,
      deletion: {
        action: "blocked",
        blockers: ["ingestion_sessions", "cleanup_jobs"]
      }
    })
  );
  assert.ok(rejected);
  assert.deepEqual(rejected.deletion.blockers, ["ingestion_sessions", "cleanup_jobs"]);
});
test("[Web/后台表单] 存储编辑只提交变化字段并省略空凭据", () => {
  const backend = {
    slug: "archive",
    sort_order: -1,
    display_name: "Archive",
    enabled: true,
    is_default: false,
    type: "s3",
    content_md5: null,
    image_count: 0,
    ingestion_session_count: 0,
    cleanup_job_count: 0,
    failed_cleanup_job_count: 0,
    exhausted_cleanup_job_count: 0,
    deletion: { action: "delete", blockers: [] },
    s3: {
      endpoint: "https://objects.example.com",
      region: "ap-southeast-1",
      bucket: "gallery",
      access_key_id: "key",
      force_path_style: false,
      root_path: "/images",
      public_base_url: "https://cdn.example.com",
      connect_timeout_seconds: 15,
      idle_timeout_seconds: 15,
      task_timeout_seconds: 300,
      secret_access_key_configured: false
    }
  } satisfies StorageBackendAdminDto;
  assert.deepEqual(storageBackendS3FormSettings(), {
    endpoint: "",
    region: "auto",
    bucket: "",
    access_key_id: "",
    force_path_style: true,
    root_path: "/",
    public_base_url: "",
    connect_timeout_seconds: 15,
    idle_timeout_seconds: 15,
    task_timeout_seconds: 300,
    secret_access_key: ""
  });
  const unchanged = storageBackendS3FormSettings(backend);
  assert.equal("secret_access_key_configured" in unchanged, false);
  assert.deepEqual(storageBackendEditConfigPatch(backend, unchanged), {});

  const presentationPatch = storageBackendEditConfigPatch(backend, {
    ...unchanged,
    public_base_url: "https://assets.example.com"
  });
  assert.deepEqual(
    { display_name: backend.display_name, ...presentationPatch },
    {
      display_name: "Archive",
      s3: { public_base_url: "https://assets.example.com" }
    },
    "保存请求不应重新发送未变化配置或空 Secret"
  );
  assert.deepEqual(
    { slug: backend.slug, ...presentationPatch },
    {
      slug: "archive",
      s3: { public_base_url: "https://assets.example.com" }
    },
    "连接测试应复用同一个差异 patch"
  );
  const credentialPatch = storageBackendEditConfigPatch(backend, {
    ...unchanged,
    secret_access_key: "replacement"
  });
  assert.deepEqual(credentialPatch, {
    s3: { secret_access_key: "replacement" }
  });
  const afterSave = storageBackendS3AfterSuccessfulSave({
    ...unchanged,
    secret_access_key: "replacement"
  });
  const refreshedBackend = {
    ...backend,
    s3: { ...backend.s3, secret_access_key_configured: true }
  };
  assert.equal(afterSave.secret_access_key, "");
  assert.deepEqual(
    storageBackendEditConfigPatch(refreshedBackend, afterSave),
    {},
    "Secret false→true 刷新后再次保存或测试不应发送只读标记或明文凭据"
  );
});
test("[Web/后台表单] 标签可视窗口逐个补齐相邻项目并独占纯纵向滚轮", () => {
  assert.deepEqual(
    chipStripScrollItemMetrics(747, 5_922, { left: -5_171, width: 117 }, 4),
    { offsetLeft: 0, offsetWidth: 117 },
    "弹窗外层坐标与 viewport 内边距必须归一化到标签内容坐标"
  );
  assert.deepEqual(
    chipStripScrollContentMetrics(
      {
        clientWidth: 208,
        scrollLeft: 300,
        scrollWidth: 508
      },
      4,
      4
    ),
    {
      clientWidth: 200,
      scrollLeft: 300,
      scrollWidth: 500
    },
    "内容模型应同时扣除两侧内边距且保持真实最大 scrollLeft"
  );
  const metrics = {
    clientWidth: 200,
    scrollLeft: 0,
    scrollWidth: 410
  };
  const items = [
    { offsetLeft: 0, offsetWidth: 60 },
    { offsetLeft: 66, offsetWidth: 60 },
    { offsetLeft: 132, offsetWidth: 60 },
    { offsetLeft: 198, offsetWidth: 60 },
    { offsetLeft: 264, offsetWidth: 140 }
  ];
  assert.deepEqual(chipStripScrollAvailability(metrics), {
    backward: false,
    forward: true
  });
  assert.equal(
    chipStripScrollNavigationTarget(metrics, items, 1),
    58,
    "前进应以最小位移只补齐首个被右侧遮挡的标签"
  );
  assert.equal(
    chipStripScrollNavigationTarget({ ...metrics, scrollLeft: 58 }, items, -1),
    0,
    "后退应以最小位移只补齐首个被左侧遮挡的标签"
  );
  const navigationInsets = {
    leading: 14,
    trailing: 14
  };
  assert.equal(
    chipStripScrollNavigationTarget(metrics, items, 1, navigationInsets),
    7,
    "按钮渐变覆盖了当前末项的一小部分时，应先以最小位移将该项补齐"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { ...metrics, scrollLeft: 58 },
      items,
      1,
      navigationInsets
    ),
    73,
    "继续前进时必须把目标标签完整移出按钮包含半透明渐变在内的覆盖区"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { ...metrics, scrollLeft: 72 },
      items,
      -1,
      navigationInsets
    ),
    51,
    "后退补齐标签时必须把其左边界移出按钮的完整覆盖区"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { clientWidth: 200, scrollLeft: 526, scrollWidth: 726 },
      [
        ...items,
        { offsetLeft: 500, offsetWidth: 140 },
        { offsetLeft: 646, offsetWidth: 80 }
      ],
      -1
    ),
    500,
    "末端输入恰好对齐时应以最小位移完整显示前一个标签"
  );
  const wideMetrics = {
    clientWidth: 200,
    scrollLeft: 0,
    scrollWidth: 490
  };
  const wideItems = [
    { offsetLeft: 0, offsetWidth: 400 },
    { offsetLeft: 406, offsetWidth: 80 }
  ];
  assert.equal(
    chipStripScrollNavigationTarget(wideMetrics, wideItems, 1),
    200,
    "超宽首项应先显示连续中段，不能只移动内边距"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { ...wideMetrics, scrollLeft: 200 },
      wideItems,
      1
    ),
    286,
    "超宽首项末端已对齐后应以最小位移补齐尾部输入组"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { ...wideMetrics, scrollLeft: 290 },
      wideItems,
      -1
    ),
    200,
    "从尾部后退应先对齐超宽项末端"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      { ...wideMetrics, scrollLeft: 200 },
      wideItems,
      -1
    ),
    0,
    "超宽项第二次后退应回到其起始边界"
  );
  const extraWideMetrics = {
    clientWidth: 200,
    scrollLeft: 0,
    scrollWidth: 690
  };
  const extraWideItems = [
    { offsetLeft: 0, offsetWidth: 600 },
    { offsetLeft: 606, offsetWidth: 80 }
  ];
  assert.deepEqual(
    [0, 200, 400].map((scrollLeft) =>
      chipStripScrollNavigationTarget(
        { ...extraWideMetrics, scrollLeft },
        extraWideItems,
        1
      )
    ),
    [200, 400, 486],
    "超过两个 viewport 的标签必须逐屏连续前进后才进入尾部输入组"
  );
  assert.deepEqual(
    [490, 400, 200].map((scrollLeft) =>
      chipStripScrollNavigationTarget(
        { ...extraWideMetrics, scrollLeft },
        extraWideItems,
        -1
      )
    ),
    [400, 200, 0],
    "超过两个 viewport 的标签必须逐屏连续后退"
  );
  assert.equal(
    chipStripScrollNavigationTarget(
      chipStripScrollContentMetrics(
        {
          clientWidth: 208,
          scrollLeft: 300,
          scrollWidth: 508
        },
        4,
        4
      ),
      [{ offsetLeft: 250, offsetWidth: 100 }],
      -1
    ),
    250,
    "普通项后退时应以最小位移让左边界落入物理可视区"
  );
  assert.deepEqual(chipStripScrollAvailability({ ...metrics, scrollLeft: 210 }), {
    backward: true,
    forward: false
  });
  assert.equal(
    chipStripVerticalWheelPixels({
      clientWidth: 200,
      deltaMode: 0,
      deltaX: 0,
      deltaY: 48
    }),
    48
  );
  assert.equal(
    chipStripVerticalWheelPixels({
      clientWidth: 200,
      deltaMode: 1,
      deltaX: 0,
      deltaY: -3
    }),
    -48
  );
  assert.equal(
    chipStripVerticalWheelPixels({
      clientWidth: 200,
      deltaMode: 2,
      deltaX: 0,
      deltaY: 1
    }),
    200
  );
  assert.equal(
    chipStripVerticalWheelPixels({
      clientWidth: 200,
      deltaMode: 0,
      deltaX: 0,
      deltaY: 0.5
    }),
    null,
    "不足一个像素的纵向噪声不得接管滚轮"
  );
  assert.equal(
    chipStripVerticalWheelPixels({
      clientWidth: 200,
      deltaMode: 0,
      deltaX: 0.25,
      deltaY: 30
    }),
    null,
    "混合 deltaX/deltaY 应保留触控板原生横向路径"
  );
  assert.equal(chipStripWheelScrollTarget(metrics, 80), 80);
  assert.equal(
    chipStripWheelScrollTarget({ ...metrics, scrollLeft: 210 }, 80),
    210,
    "末端纵向滚轮仍应锁定在标签横向边界"
  );
});
test("[Web/后台表单] 标签翻页键的键盘焦点保留草稿且 disabled 切换重算溢出", async () => {
  const { window, document } = parseHTML(
    "<!doctype html><html><body><div id=root></div><button id=outside>外部</button></body></html>"
  );
  const React = await import("react");
  const resizeCallbacks = new Map<Element, () => void>();
  class TestResizeObserver {
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      resizeCallbacks.set(target, () => this.callback([], this as unknown as ResizeObserver));
    }
    unobserve() {}
    disconnect() {}
  }
  const matchMedia = (query: string) => ({
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {}
  });
  let animationFrame = 0;
  const frameTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = ++animationFrame;
    frameTimers.set(
      id,
      setTimeout(() => {
        frameTimers.delete(id);
        callback(0);
      }, 0)
    );
    return id;
  };
  const cancelAnimationFrame = (id: number) => {
    const timer = frameTimers.get(id);
    if (timer) clearTimeout(timer);
    frameTimers.delete(id);
  };
  const getComputedStyle = () =>
    ({
      paddingLeft: "4px",
      paddingRight: "4px",
      overflow: "visible",
      overflowX: "auto",
      overflowY: "visible"
    }) as CSSStyleDeclaration;
  Object.assign(window, {
    innerWidth: 1_024,
    innerHeight: 768,
    matchMedia,
    ResizeObserver: TestResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    getComputedStyle
  });
  Object.defineProperties(window.HTMLElement.prototype, {
    clientHeight: { configurable: true, get: () => 0 },
    clientWidth: { configurable: true, get: () => 0 },
    offsetHeight: { configurable: true, get: () => 0 },
    offsetWidth: { configurable: true, get: () => 0 },
    scrollHeight: { configurable: true, get: () => 0 },
    scrollWidth: { configurable: true, get: () => 0 }
  });
  const installedGlobals = {
    window,
    self: window,
    document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    EventTarget: window.EventTarget,
    MutationObserver: window.MutationObserver,
    ResizeObserver: TestResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    getComputedStyle,
    React,
    IS_REACT_ACT_ENVIRONMENT: true
  };
  const restoreGlobals = installProperties(globalThis, installedGlobals);

  let unmountRoot: (() => Promise<void>) | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    const changes: string[][] = [];
    const renderTagInputs = (disabled: boolean, value = ["alpha", "beta"]) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(TagInput, {
          key: "decoy",
          value: ["decoy"],
          onChange: () => {},
          suggestions: [],
          disabled,
          ariaLabel: "前置标签",
          className: "decoy-tag-input"
        }),
        React.createElement(TagInput, {
          key: "target",
          value,
          onChange: (next: string[]) => changes.push(next),
          suggestions: [
            {
              slug: "draft-pending",
              display_name: "Draft pending"
            }
          ],
          disabled,
          ariaLabel: "测试标签",
          className: "target-tag-input"
        })
      );
    const container = document.getElementById("root");
    assert.ok(container);
    const root = createRoot(container);
    unmountRoot = async () => {
      await React.act(async () => root.unmount());
    };
    await React.act(async () => {
      root.render(renderTagInputs(true));
      await Promise.resolve();
    });

    const control = container.querySelector<HTMLElement>(".target-tag-input");
    assert.ok(control);
    const viewport = control.querySelector<HTMLElement>(".chip-strip-scroll-window");
    assert.ok(viewport);
    let clientWidth = 100;
    let scrollWidth = 300;
    let scrollLeft = 0;
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => scrollWidth },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        }
      }
    });
    await React.act(async () => {
      root.render(renderTagInputs(false));
      await Promise.resolve();
    });

    const input = control.querySelector<HTMLInputElement>(".tag-input-field");
    const decoyInput = container.querySelector<HTMLInputElement>(
      ".decoy-tag-input .tag-input-field"
    );
    const navigation = [
      ...control.querySelectorAll<HTMLButtonElement>("[data-chip-strip-scroll-navigation]")
    ];
    const removeButton = control.querySelector<HTMLButtonElement>(".tag-chip-remove");
    const backward = navigation[0];
    const forward = navigation[1];
    assert.ok(input && decoyInput && removeButton && backward && forward);
    const testRect = (left: number, width: number) => ({
      bottom: 36,
      height: 36,
      left,
      right: left + width,
      top: 0,
      width,
      x: left,
      y: 0,
      toJSON: () => ({})
    });
    Object.defineProperty(viewport, "getBoundingClientRect", {
      configurable: true,
      value: () => testRect(0, 100)
    });
    Object.defineProperty(backward, "getBoundingClientRect", {
      configurable: true,
      value: () => testRect(-4, 22)
    });
    Object.defineProperty(forward, "getBoundingClientRect", {
      configurable: true,
      value: () => testRect(82, 22)
    });
    Object.defineProperty(removeButton, "getBoundingClientRect", {
      configurable: true,
      value: () => testRect(0, 24)
    });
    for (const item of control.querySelectorAll<HTMLElement>("[data-chip-strip-scroll-item]")) {
      Object.defineProperty(item, "getBoundingClientRect", {
        configurable: true,
        value: () => testRect(4, 0)
      });
    }
    assert.equal(forward.disabled, false, "启用态内容溢出后应显示前进键");

    const dispatchWheel = async (
      target: Element,
      deltaX: number,
      deltaY: number
    ) => {
      const event = new window.Event("wheel", {
        bubbles: true,
        cancelable: true
      });
      Object.defineProperties(event, {
        deltaMode: { configurable: true, value: 0 },
        deltaX: { configurable: true, value: deltaX },
        deltaY: { configurable: true, value: deltaY }
      });
      await React.act(async () => {
        target.dispatchEvent(event);
        await Promise.resolve();
      });
      return event;
    };
    const movingWheel = await dispatchWheel(forward, 0, 40);
    assert.equal(movingWheel.defaultPrevented, true, "按钮覆盖区的鼠标滚轮也应归标签框所有");
    assert.equal(scrollLeft, 40, "标签框内纯纵向滚轮应转换为横向位移");
    viewport.dispatchEvent(new window.Event("scrollend"));
    const wheelTargets: number[] = [];
    Object.defineProperty(viewport, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        wheelTargets.push(value);
      }
    });
    await dispatchWheel(viewport, 0, 40);
    scrollLeft = 45;
    await dispatchWheel(viewport, 0, 40);
    assert.deepEqual(wheelTargets, [80, 120], "平滑尚未抵达时连续滚轮应累计目标位移");
    await dispatchWheel(viewport, 0, -20);
    assert.equal(wheelTargets.at(-1), 25, "反向滚轮从当前可见位置立即回退");
    viewport.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    scrollLeft = 90;
    await dispatchWheel(viewport, 0, 40);
    assert.equal(wheelTargets.at(-1), 130, "直接操作后不沿用旧滚轮目的地");
    scrollLeft = 130;
    viewport.dispatchEvent(new window.Event("scrollend"));
    Object.defineProperty(viewport, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = value;
      }
    });
    scrollLeft = 200;
    const edgeWheel = await dispatchWheel(forward, 0, 40);
    assert.equal(edgeWheel.defaultPrevented, true, "到达横向边界后不得把滚轮交还页面");
    assert.equal(scrollLeft, 200, "边界滚轮不得越过标签内容范围");
    const trackpadWheel = await dispatchWheel(viewport, 12, 40);
    assert.equal(trackpadWheel.defaultPrevented, false, "带水平分量的触控板事件应保留原生路径");
    assert.equal(scrollLeft, 200, "触控板事件不得再由纵向转换路径重复移动");
    scrollLeft = 0;

    let activeElement: Element | null = null;
    Object.defineProperty(document, "activeElement", {
      configurable: true,
      get: () => activeElement
    });
    Object.defineProperty(input, "focus", {
      configurable: true,
      value: () => {
        activeElement = input;
      }
    });
    Object.defineProperty(decoyInput, "focus", {
      configurable: true,
      value: () => {
        activeElement = decoyInput;
      }
    });
    for (const button of navigation) {
      Object.defineProperty(button, "focus", {
        configurable: true,
        value: () => {
          if (!button.disabled) activeElement = button;
        }
      });
    }
    await React.act(async () => {
      input.focus();
      inputText(window as Window, input, "draft-pending");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(input.value, "draft-pending");
    assert.equal(input.getAttribute("aria-expanded"), "true");

    const blankPress = dispatchDomEvent(window as Window, viewport, "pointerdown", {
      button: 0,
      clientX: 0,
      clientY: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse"
    });
    assert.equal(blankPress.defaultPrevented, true, "内部空白按下必须保留编辑器焦点");
    assert.equal(document.activeElement, input);
    const touchPress = dispatchDomEvent(window as Window, viewport, "pointerdown", {
      button: 0,
      clientX: 20,
      clientY: 20,
      isPrimary: true,
      pointerId: 2,
      pointerType: "touch"
    });
    assert.equal(touchPress.defaultPrevented, false, "内部触控按下必须继续交给横向手势");
    const firstChip = control.querySelector<HTMLElement>(".tag-chip");
    assert.ok(firstChip);
    type TestTouch = {
      identifier: number;
      clientX: number;
      clientY: number;
    };
    const dispatchTouch = async (
      target: Element,
      type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
      touches: TestTouch[],
      changedTouches: TestTouch[]
    ) => {
      const event = new window.Event(type, {
        bubbles: true,
        cancelable: true
      });
      Object.defineProperties(event, {
        touches: { configurable: true, value: touches },
        changedTouches: { configurable: true, value: changedTouches }
      });
      await React.act(async () => {
        target.dispatchEvent(event);
        await Promise.resolve();
      });
      return event;
    };
    activeElement = forward;
    scrollLeft = 0;
    await dispatchTouch(
      viewport,
      "touchstart",
      [{ identifier: 2, clientX: 20, clientY: 20 }],
      [{ identifier: 2, clientX: 20, clientY: 20 }]
    );
    await dispatchTouch(
      viewport,
      "touchmove",
      [{ identifier: 2, clientX: 25, clientY: 20 }],
      [{ identifier: 2, clientX: 25, clientY: 20 }]
    );
    const dragTouchEnd = await dispatchTouch(
      viewport,
      "touchend",
      [],
      [{ identifier: 2, clientX: 25, clientY: 20 }]
    );
    assert.equal(dragTouchEnd.defaultPrevented, false, "横向手势抬起不得取消原生路径");
    assert.equal(document.activeElement, forward, "横向移动达到手势阈值后不得抢回输入焦点");
    assert.equal(scrollLeft, 0, "横向手势的触控路径不得重复移动标签窗口");
    await dispatchTouch(
      firstChip,
      "touchstart",
      [{ identifier: 3, clientX: 20, clientY: 20 }],
      [{ identifier: 3, clientX: 20, clientY: 20 }]
    );
    await dispatchTouch(
      firstChip,
      "touchmove",
      [{ identifier: 3, clientX: 22, clientY: 21 }],
      [{ identifier: 3, clientX: 22, clientY: 21 }]
    );
    const tapTouchEnd = await dispatchTouch(
      firstChip,
      "touchend",
      [],
      [{ identifier: 3, clientX: 22, clientY: 21 }]
    );
    assert.equal(
      tapTouchEnd.defaultPrevented,
      true,
      "触控轻点必须在原生 touchend 取消兼容焦点与 click"
    );
    assert.equal(
      document.activeElement,
      input,
      "未达到手势阈值的 touchend 必须直接聚焦末尾编辑器"
    );
    assert.equal(
      scrollLeft,
      200,
      "已有标签占满视区时，聚焦必须同时露出末尾输入位置"
    );
    const synthesizedClick = dispatchDomEvent(window as Window, firstChip, "click");
    assert.equal(
      synthesizedClick.defaultPrevented,
      true,
      "非 Touch-Event 浏览器的 click 回退仍须阻止默认焦点离开编辑器"
    );
    assert.equal(document.activeElement, input);
    await React.act(async () => {
      scrollLeft = 0;
      dispatchDomEvent(window as Window, viewport, "scroll");
      await Promise.resolve();
    });
    activeElement = decoyInput;
    const dragPress = dispatchDomEvent(window as Window, removeButton, "pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 18,
      isPrimary: true,
      pointerId: 40,
      pointerType: "touch"
    });
    dispatchDomEvent(window as Window, removeButton, "pointermove", {
      button: 0,
      clientX: 15,
      clientY: 18,
      isPrimary: true,
      pointerId: 40,
      pointerType: "touch"
    });
    const dragRelease = dispatchDomEvent(window as Window, removeButton, "pointerup", {
      button: 0,
      clientX: 15,
      clientY: 18,
      isPrimary: true,
      pointerId: 40,
      pointerType: "touch"
    });
    assert.equal(dragPress.defaultPrevented, true, "删除键触控按下应继续保留原输入焦点");
    assert.equal(dragRelease.defaultPrevented, false, "达到手势阈值的松手不得提交按钮激活");
    assert.equal(changes.length, 0, "从删除键开始拖动标签窗口不得移除标签");
    assert.equal(document.activeElement, decoyInput, "删除键拖动不得抢走其他输入框焦点");

    dispatchDomEvent(window as Window, removeButton, "pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 18,
      isPrimary: true,
      pointerId: 41,
      pointerType: "touch"
    });
    dispatchDomEvent(window as Window, removeButton, "pointermove", {
      button: 0,
      clientX: 13,
      clientY: 18,
      isPrimary: true,
      pointerId: 41,
      pointerType: "touch"
    });
    const tapRelease = dispatchDomEvent(window as Window, removeButton, "pointerup", {
      button: 0,
      clientX: 13,
      clientY: 18,
      isPrimary: true,
      pointerId: 41,
      pointerType: "touch"
    });
    assert.equal(tapRelease.defaultPrevented, true, "阈值内轻点仍应激活标签删除键");
    assert.deepEqual(changes, [["beta"]], "轻点标签删除键仍应只移除对应标签");
    changes.length = 0;
    input.focus();

    const removePress = dispatchDomEvent(window as Window, removeButton, "pointerdown", {
      button: 0,
      clientX: 10,
      clientY: 18,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse"
    });
    assert.equal(removePress.defaultPrevented, true, "chip 移除键按下必须保留编辑器焦点");
    assert.equal(document.activeElement, input);

    await React.act(async () => {
      dispatchDomEvent(window as Window, input, "focusout", { relatedTarget: forward });
      await Promise.resolve();
    });
    assert.equal(changes.length, 0, "Tab 到翻页键不得提交草稿");
    assert.equal(input.value, "draft-pending", "Tab 到翻页键不得清空输入");
    assert.equal(
      input.getAttribute("aria-expanded"),
      "true",
      "翻页键取得键盘焦点时建议菜单应保持"
    );

    await React.act(async () => {
      activeElement = forward;
      assert.equal(document.activeElement, forward);
      dispatchDomEvent(window as Window, forward, "click");
      dispatchDomEvent(window as Window, forward, "focusout", { relatedTarget: input });
      await Promise.resolve();
    });
    assert.equal(changes.length, 0, "键盘与辅助技术 click 路径不得提交草稿");
    assert.equal(input.value, "draft-pending");
    assert.equal(forward.disabled, true, "到达末端后前进键必须立即失效");
    assert.equal(
      document.activeElement,
      input,
      "当前键盘导航按钮失效前必须把焦点无结算地归还输入"
    );
    assert.equal(input.getAttribute("aria-expanded"), "true");

    dispatchDomEvent(window as Window, input, "compositionstart");
    activeElement = removeButton;
    scrollWidth = 180;
    scrollLeft = 0;
    await React.act(async () => {
      root.render(renderTagInputs(true));
      await Promise.resolve();
    });
    assert.equal(input.disabled, false, "复合禁用不应原生禁用焦点落点");
    assert.equal(input.getAttribute("aria-disabled"), "true");
    assert.equal(control.hasAttribute("aria-disabled"), false);
    assert.equal(control.hasAttribute("data-tag-input-disabled"), true);
    assert.equal(removeButton.isConnected, true, "禁用切换不得移除当前内部焦点 owner");
    assert.equal(removeButton.getAttribute("aria-disabled"), "true");
    assert.equal(removeButton.tabIndex, -1);
    await React.act(async () => {
      dispatchDomEvent(window as Window, removeButton, "click");
      await Promise.resolve();
    });
    assert.equal(changes.length, 0, "禁用态保留可见删除符号仍不得移除标签");
    assert.equal(document.activeElement, input, "禁用切换应先把 chip 移除键焦点归还输入");
    assert.equal(input.tabIndex, -1, "禁用态输入不得进入顺序 Tab 导航");
    assert.equal(scrollLeft, 0, "禁用态方向交接测试应从左端开始");
    assert.equal(backward.disabled, true);
    assert.equal(forward.disabled, false);
    await React.act(async () => {
      activeElement = forward;
      dispatchDomEvent(window as Window, forward, "click");
      await Promise.resolve();
    });
    assert.equal(scrollLeft, 80, "禁用态前进键应移动到右端");
    assert.equal(forward.disabled, true);
    assert.equal(backward.disabled, false);
    assert.equal(
      document.activeElement,
      input,
      "整体禁用时应由只读编辑器稳定接管键盘焦点"
    );
    assert.equal(changes.length, 0, "禁用态翻页方向互换不得提交草稿");
    assert.equal(input.value, "draft-pending");

    scrollWidth = 100;
    scrollLeft = 0;
    await React.act(async () => {
      dispatchDomEvent(window as Window, viewport, "scroll");
      await Promise.resolve();
    });
    assert.equal(backward.disabled, true);
    assert.equal(
      document.activeElement,
      input,
      "禁用态无可用方向时焦点仍应留在标签复合控件内"
    );
    assert.equal(changes.length, 0, "整体禁用时导航键失焦不得提交草稿");
    assert.equal(input.value, "draft-pending", "整体禁用时应保留未结算草稿");
    assert.equal(
      forward.disabled,
      true,
      "禁用期间可用宽度变化后应立即隐藏失效翻页键"
    );

    scrollWidth = 300;
    await React.act(async () => {
      root.render(renderTagInputs(false));
      await Promise.resolve();
    });
    assert.equal(
      forward.disabled,
      false,
      "恢复可编辑并重新溢出后应立即恢复前进键"
    );
    assert.equal(
      document.activeElement,
      input,
      "复合控件恢复编辑时应保留输入焦点"
    );
    await React.act(async () => {
      const event = dispatchDomEvent(window as Window, input, "keydown", {
        key: "Enter",
        keyCode: 13,
        isComposing: false
      });
      assert.equal(event.defaultPrevented, true, "恢复编辑后 Enter 不得被残留 IME 状态吞掉");
      await Promise.resolve();
    });
    assert.deepEqual(changes, [["alpha", "beta", "draft-pending"]]);
    await React.act(async () => {
      inputText(window as Window, input, "draft-final");
      await Promise.resolve();
    });

    const outside = document.getElementById("outside");
    assert.ok(outside);
    await React.act(async () => {
      dispatchDomEvent(window as Window, input, "focusout", { relatedTarget: outside });
      await Promise.resolve();
    });
    assert.deepEqual(
      changes,
      [
        ["alpha", "beta", "draft-pending"],
        ["alpha", "beta", "draft-final"]
      ],
      "焦点真正离开整个控件后才结算草稿"
    );

    viewport.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    scrollLeft = 100;
    Object.defineProperty(viewport, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        wheelTargets.push(value);
      }
    });
    await dispatchWheel(viewport, 0, -40);
    assert.equal(wheelTargets.at(-1), 60);
    await React.act(async () => {
      root.render(renderTagInputs(false, ["alpha", "beta", "portal-choice"]));
      await Promise.resolve();
    });
    assert.equal(wheelTargets.at(-1), scrollWidth, "外部建议更新标签后应显示输入末端");
    scrollLeft = 200;
    await dispatchWheel(viewport, 0, -40);
    assert.equal(wheelTargets.at(-1), 160, "新增标签定位后不再沿用此前滚轮目标");
    clientWidth = 120;
    await React.act(async () => resizeCallbacks.get(viewport)?.());
    scrollLeft = 180;
    await dispatchWheel(viewport, 0, -40);
    assert.equal(wheelTargets.at(-1), 140, "尺寸变化后滚轮从新的可见位置继续");

    await unmountRoot();
    unmountRoot = undefined;
  } finally {
    await unmountRoot?.();
    for (const timer of frameTimers.values()) clearTimeout(timer);
    restoreGlobals();
  }
});
test("[Web/后台表单] 后台配置首载失败可重试，配置到达前不挂载，后台刷新失败保留已编辑页面", async (t) => {
  const h = await createConfigStreamHarness(t);
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { AdminSettingsBoundary } =
    await import("../../../packages/web/src/components/feedback/AdminSettingsBoundary.tsx");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  t.after(() => client.clear());
  let mounts = 0;
  function Page({ pageSize }: { pageSize: number }) {
    const [value, setValue] = h.React.useState(() => {
      mounts += 1;
      return pageSize;
    });
    return h.React.createElement(
      "button",
      { onClick: () => setValue((current) => current + 1) },
      String(value)
    );
  }
  await h.render(
    h.React.createElement(
      QueryClientProvider,
      { client },
      h.React.createElement(AdminSettingsBoundary, {
        children: (settings) =>
          h.React.createElement(Page, { pageSize: settings.admin.image_page_size })
      })
    )
  );
  assert.equal(mounts, 0);
  assert.equal(h.pending.length, 1);
  await h.respond(0, { error: "暂时不可用" }, 503);
  assert.equal(mounts, 0);
  assert.ok(h.document.querySelector('[role="alert"]'));
  const retry = [...h.document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("重试")
  );
  assert.ok(retry);
  await h.React.act(async () => retry.click());
  assert.equal(h.pending.length, 2);
  await h.respond(1, { settings: { admin: { image_page_size: 73 } } });
  assert.equal(mounts, 1);
  assert.equal(h.document.querySelector("button")?.textContent, "73");
  await h.React.act(async () => h.document.querySelector("button")!.click());
  await h.React.act(async () => {
    void client.refetchQueries({ queryKey: queryKeys.settings });
  });
  await h.respond(2, { error: "刷新失败" }, 503);
  assert.equal(h.document.querySelector("button")?.textContent, "74");
  assert.equal(mounts, 1, "已有设置的后台失败不能重挂内容接入与编辑状态");
});
test("[Web/后台表单] 日志等级保存隔离旧读取，跨文件缓存采用确认值且刷新失败不回退", async (t) => {
  const h = await createConfigStreamHarness(t, { honorAbort: false });
  const clock = installControlledClock(t, h.window);
  const { LogPage } = await import("../../../packages/web/src/pages/admin/logs/LogPage.tsx");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { ActionFeedbackProvider } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  t.after(() => client.clear());
  const payload = (level: string, selected = "app.log") => ({
    level,
    selected,
    content: "existing log",
    bytes_read: 12,
    limit_bytes: 100,
    truncated: false,
    files: ["app.log", "old.log"].map((name) => ({
      name,
      size: 12,
      modified_at: "2026-09-05T00:00:00Z"
    }))
  });
  client.setQueryData([...queryKeys.logs, ""], payload("WARN"));
  client.setQueryData([...queryKeys.logs, "old.log"], payload("WARN", "old.log"));
  await h.render(
    h.React.createElement(
      QueryClientProvider,
      { client },
      h.React.createElement(ActionFeedbackProvider, null, h.React.createElement(LogPage))
    )
  );
  const select = (label: string) =>
    h.document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
  const choose = async (label: string, value: string) => {
    await h.React.act(async () => {
      dispatchDomEvent(h.window, select(label), "click", { detail: 0 });
      await Promise.resolve();
    });
    const option = [
      ...h.document.querySelectorAll<HTMLButtonElement>(
        `[role="listbox"][aria-label="${label}"] [role="option"]`
      )
    ].find((entry) => entry.textContent === value);
    assert.ok(option, `${label} 应显示 ${value} 选项`);
    await h.React.act(async () => {
      dispatchDomEvent(h.window, option, "click", { detail: 0 });
      await Promise.resolve();
    });
    await h.flush();
  };
  const visibleLevel = () => select("日志写入等级").textContent;
  await h.React.act(async () => {
    void client.refetchQueries({ queryKey: [...queryKeys.logs, ""], exact: true });
  });
  await choose("日志写入等级", "INFO");
  assert.equal(h.pending.length, 2);
  await choose("日志文件", "old.log");
  const successfulLevelSave = h.respond(1, { level: "INFO" });
  await Promise.resolve();
  await clock.advanceBy(499);
  assert.equal(select("日志写入等级").hasAttribute("disabled"), true);
  await clock.advanceBy(1);
  await successfulLevelSave;
  assert.equal(h.pending[0].signal?.aborted, true);
  assert.equal(h.pending.length, 3, "保存后只刷新当前文件一次");
  assert.equal(h.pending[2].path, "/api/admin/logs?file=old.log");
  await h.respond(0, payload("WARN"));
  await h.respond(2, { error: "failed" }, 503);
  assert.equal(visibleLevel(), "INFO");
  assert.equal(select("日志写入等级").hasAttribute("disabled"), false);
  for (const file of ["", "old.log"])
    assert.equal(client.getQueryData<any>([...queryKeys.logs, file]).level, "INFO");
  await choose("日志文件", "app.log");
  assert.equal(visibleLevel(), "INFO");
  await h.respond(3, payload("INFO"));
  await choose("日志写入等级", "DEBUG");
  const failedLevelSave = h.respond(4, { error: "POST failed" }, 503);
  await Promise.resolve();
  await clock.advanceBy(499);
  assert.equal(select("日志写入等级").hasAttribute("disabled"), true);
  await clock.advanceBy(1);
  await failedLevelSave;
  assert.equal(visibleLevel(), "INFO");
  assert.equal(select("日志写入等级").hasAttribute("disabled"), false);
  assert.equal(h.pending.length, 5, "失败提交不发起刷新");
});

test("[Web/后台表单] 跨页移除指定标签只提交命中的图片并保留同批编辑", async (t) => {
  const h = await createConfigStreamHarness(t);
  h.window.scrollTo = () => {};
  t.after(installProperties(HTMLElement.prototype, { clientLeft: 0, clientTop: 0 }));
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { MemoryRouter } = await import("react-router");
  const { AuthSessionProvider } = await import("../../../packages/web/src/hooks/useAuthSession.tsx");
  const { ImageMetadataEditorDialog } =
    await import("../../../packages/web/src/components/image/editor/ImageMetadataEditorDialog.tsx");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  client.setQueryData(queryKeys.me, {
    authenticated: true, username: "reviewer", role: "image", permissions: []
  });
  client.setQueryData(queryKeys.storageOptions, { backends: [] });
  const items = [
    editableImage("00000000-0000-7000-8000-000000000641", { tags: ["remove", "keep"] }),
    editableImage("00000000-0000-7000-8000-000000000642", { tags: ["keep"] }),
    editableImage("00000000-0000-7000-8000-000000000643", { tags: ["remove"] })
  ];
  const { createElement } = h.React;
  await h.render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: ["/admin/images"] },
      createElement(AuthSessionProvider, null,
        createElement(ImageMetadataEditorDialog, {
          items, pageSize: 2, themes: [], allTags: [], authors: [], onClose: () => {}
        })
      )
    )
  ));
  const click = async (element: HTMLElement) => h.React.act(async () => element.click());
  await h.React.act(async () =>
    inputText(h.window, h.document.querySelector<HTMLInputElement>('input[placeholder="标题"]')!, "edited")
  );
  await click(h.document.querySelector<HTMLButtonElement>('[aria-label="更多批量属性操作"]')!);
  await click([...h.document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((entry) => entry.textContent === "移除指定标签")!);
  const dialog = h.document.querySelector<HTMLElement>('[role="dialog"][aria-label="移除指定标签"]')!;
  const label = [...dialog.querySelectorAll("label")].find((row) => row.textContent?.includes("remove"))!;
  const checkbox = label.querySelector("input")!;
  checkbox.checked = true;
  await click(checkbox);
  await click(dialog.querySelector<HTMLButtonElement>("button.danger-button")!);
  assert.equal(h.pending.length, 0);
  // 确认移除后立即保存，也必须包含本次标签变更。
  await h.React.act(async () =>
    dispatchDomEvent(h.window, h.document.querySelector("form")!, "submit")
  );
  assert.equal(h.pending.length, 1);
  assert.equal(h.pending[0].path, "/api/admin/images/update");
  assert.deepEqual(JSON.parse(String(h.pending[0].body)), {
    items: [{ id: items[0].id, title: "edited", tags: ["keep"] }, { id: items[2].id, tags: [] }]
  });
  await h.respond(0, imageUpdateResponse([items[0].id, items[2].id]));
  await h.respond(1, { items: [
    { ...items[0], title: "edited", tags: ["keep"] }, items[1], { ...items[2], tags: [] }
  ] });
});

test("[Web/后台表单] 权威保存完成后列表读取挂起不锁住编辑器，刷新错误仍归列表查询", async (t) => {
  const h = await createConfigStreamHarness(t);
  h.window.scrollTo = () => {};
  const clock = installControlledClock(t, h.window, { includeGlobalTimers: true });
  const { QueryClient, QueryClientProvider, QueryObserver } = await import("@tanstack/react-query");
  const { MemoryRouter } = await import("react-router");
  const { AuthSessionProvider } =
    await import("../../../packages/web/src/hooks/useAuthSession.tsx");
  const { ImageMetadataEditorDialog } =
    await import("../../../packages/web/src/components/image/editor/ImageMetadataEditorDialog.tsx");
  const { adminImageListQuery } =
    await import("../../../packages/web/src/pages/admin/images/image-admin-list-query.ts");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } }
  });
  t.after(() => client.clear());
  client.setQueryData(queryKeys.me, {
    authenticated: true,
    username: "reviewer",
    role: "image",
    permissions: []
  });
  client.setQueryData(queryKeys.storageOptions, { backends: [] });
  const before = editableImage("00000000-0000-7000-8000-000000000633");
  const after = { ...before, title: "saved title" };
  const listOptions = adminImageListQuery(
    "ready",
    { device: "", brightness: "", theme: "", tag: "", author: "" },
    "all",
    1,
    20
  );
  client.setQueryData(listOptions.queryKey, { items: [before], total: 1, etag: "" });
  const list = new QueryObserver(client, listOptions);
  const unsubscribe = list.subscribe(() => {});
  t.after(unsubscribe);
  let closed = 0;
  await h.render(
    h.React.createElement(
      QueryClientProvider,
      { client },
      h.React.createElement(
        MemoryRouter,
        { initialEntries: ["/admin/images"] },
        h.React.createElement(
          AuthSessionProvider,
          null,
          h.React.createElement(ImageMetadataEditorDialog, {
            items: [before],
            pageSize: 10,
            themes: [],
            allTags: [],
            authors: [],
            onClose: () => {
              closed++;
            },
            onTrashCommitted: async () => {},
            onSaved: async (commit) => {
              assert.ok(commit);
              await invalidateImageDataAfterMetadataSave(
                client,
                commit.updates,
                commit.authoritativeItems
              );
            }
          })
        )
      )
    )
  );
  await h.React.act(async () =>
    inputText(
      h.window,
      h.document.querySelector<HTMLInputElement>('input[placeholder="标题"]')!,
      "saved title"
    )
  );
  const save = [...h.document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("保存1项")
  );
  assert.ok(save);
  assert.equal(save.disabled, false);
  await h.React.act(async () => dispatchDomEvent(h.window, save.closest("form")!, "submit"));
  assert.ok(h.pending[0].path.endsWith("/images/update"));
  await h.respond(0, imageUpdateResponse([before.id]));
  assert.ok(h.pending[1].path.endsWith("/images/snapshot"));
  await h.respond(1, { items: [after] });
  assert.match(h.pending[2].path, /\/images\?/u);
  assert.equal(list.getCurrentResult().isFetching, true);
  await clock.advanceBy(500);
  await h.flush();
  assert.equal(
    h.document.querySelector<HTMLButtonElement>('button[title="关闭"]')!.disabled,
    false
  );
  assert.ok(h.document.querySelector(".image-editor-save-badge.is-saved"));
  await h.React.act(async () =>
    h.document.querySelector<HTMLButtonElement>('button[title="关闭"]')!.click()
  );
  await h.React.act(async () =>
    dispatchDomEvent(h.window, h.document.querySelector(".image-editor-modal")!.closest("[data-dialog-frame]")!, "animationend")
  );
  assert.equal(closed, 1, "派生查询未返回时也能正常关闭已保存编辑器");
  await h.render(null);
  await h.respond(2, { error: "list refresh unavailable" }, 503);
  assert.equal(list.getCurrentResult().isError, true);
  assert.equal(list.getCurrentResult().isFetching, false);
  assert.equal(h.pending.filter((request) => request.path.endsWith("/images/update")).length, 1);
});

for (const count of [1, 2]) {
  test(`[Web/后台表单] 图片编辑 ${count} 张删除以按钮二次确认提交并保留未完成成员`, async (t) => {
    const h = await createConfigStreamHarness(t);
    h.window.scrollTo = () => {};
    const clock = installControlledClock(t, h.window);
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { MemoryRouter } = await import("react-router");
    const { AuthSessionProvider } =
      await import("../../../packages/web/src/hooks/useAuthSession.tsx");
    // 定向运行时由本用例自行导入编辑器，不依赖其他用例预载。
    const { ImageMetadataEditorDialog } =
      await import("../../../packages/web/src/components/image/editor/ImageMetadataEditorDialog.tsx");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } }
    });
    t.after(() => client.clear());
    client.setQueryData(queryKeys.me, {
      authenticated: true,
      username: "reviewer",
      role: "image",
      permissions: []
    });
    client.setQueryData(queryKeys.storageOptions, { backends: [] });
    const items = Array.from({ length: count }, (_, index) => editableImage(`image-${index}`));
    const committed: string[][] = [];
    let closed = 0;
    await h.render(
      h.React.createElement(
        QueryClientProvider,
        { client },
        h.React.createElement(
          MemoryRouter,
          { initialEntries: ["/admin/images"] },
          h.React.createElement(
            AuthSessionProvider,
            null,
            h.React.createElement(ImageMetadataEditorDialog, {
              items,
              pageSize: 10,
              themes: [],
              allTags: [],
              authors: [],
              onClose: () => {
                closed += 1;
              },
              onSaved: async () => {},
              onTrashCommitted: (ids) => {
                committed.push(ids);
              }
            })
          )
        )
      )
    );
    const button = () =>
      h.document.querySelector<HTMLButtonElement>(".image-editor-trash-trigger")!;
    const click = async () => h.React.act(async () => button().click());
    assert.equal(
      button().getAttribute("aria-label"),
      count === 1 ? "删除此图片" : "删除这 2 张图片"
    );
    await click();
    assert.equal(button().getAttribute("aria-pressed"), "true");
    assert.equal(h.pending.length, 0, "首次点击只进入确认");
    await h.React.act(async () => dispatchDomEvent(h.window, h.document.body, "pointerdown"));
    assert.equal(button().getAttribute("aria-pressed"), "false");
    await click();
    assert.equal(h.pending.length, 0, "取消确认后需要重新确认");
    await click();
    assert.equal(h.pending[0].path, "/api/admin/images/trash");
    assert.deepEqual(JSON.parse(String(h.pending[0].body)), { ids: items.map((item) => item.id) });
    assert.equal(button().hasAttribute("disabled"), true);
    // 首次只有前 count - 1 项成功，最后一项由权威快照确认仍可编辑。
    const succeeded = items.slice(0, -1).map((item) => item.id);
    const remaining = items.at(-1)!;
    await h.respond(0, {
      trashed: succeeded.length,
      results: succeeded.map((id) => ({ id, status: "trashed" }))
    });
    assert.equal(h.pending[1].path, "/api/admin/images/snapshot");
    assert.deepEqual(JSON.parse(String(h.pending[1].body)), { ids: [remaining.id] });
    await h.respond(1, { items: [remaining] });
    await clock.advanceBy(500);
    await h.flush();
    assert.equal(closed, 0);
    assert.match(h.document.querySelector('[role="alert"]')!.textContent!, /仍可编辑/);
    assert.deepEqual(committed, succeeded.length ? [succeeded] : []);
    assert.equal(button().hasAttribute("disabled"), false);
    assert.equal(
      button().getAttribute("aria-label"),
      count === 1 ? "删除此图片" : "删除这 1 张图片"
    );
    await click();
    assert.equal(h.pending.length, 2, "未完成成员再次删除仍需确认");
    await click();
    assert.deepEqual(JSON.parse(String(h.pending[2].body)), { ids: [remaining.id] });
    await h.respond(2, { trashed: 1, results: [{ id: remaining.id, status: "trashed" }] });
    await clock.advanceBy(500);
    await h.flush();
    await h.React.act(async () =>
      dispatchDomEvent(h.window, h.document.querySelector(".image-editor-modal")!.closest("[data-dialog-frame]")!, "animationend")
    );
    assert.equal(closed, 1, "所有活动成员删除成功后关闭编辑窗口");
    assert.deepEqual(
      committed.flat(),
      items.map((item) => item.id)
    );
  });
}

test("[Web/后台表单] 存储能力显示三态，连接测试后刷新一次注册表", async (t) => {
  const h = await createConfigStreamHarness(t);
  h.window.scrollTo = () => {};
  const clock = installControlledClock(t, h.window);
  const { StorageSettings } =
    await import("../../../packages/web/src/pages/admin/storage/StorageSettings.tsx");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { ActionFeedbackProvider } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  t.after(() => client.clear());
  const backend = {
    slug: "archive",
    sort_order: -1,
    display_name: "Archive",
    type: "s3",
    enabled: true,
    is_default: false,
    image_count: 0,
    ingestion_session_count: 0,
    cleanup_job_count: 0,
    failed_cleanup_job_count: 0,
    exhausted_cleanup_job_count: 0,
    deletion: { action: "delete", blockers: [] },
    content_md5: null,
    s3: { ...storageBackendS3FormSettings(), secret_access_key_configured: true }
  } satisfies StorageBackendAdminDto;
  client.setQueryData(queryKeys.storageBackends, { backends: [backend] });
  await h.render(
    h.React.createElement(
      QueryClientProvider,
      { client },
      h.React.createElement(ActionFeedbackProvider, null, h.React.createElement(StorageSettings))
    )
  );
  const checksum = () => h.document.querySelector(".storage-card-checksum")?.textContent ?? "";
  assert.equal(checksum(), "");
  for (const content_md5 of [true, false, null]) {
    await h.React.act(async () =>
      client.setQueryData(queryKeys.storageBackends, { backends: [{ ...backend, content_md5 }] })
    );
    await h.flush();
    assert.equal(
      checksum(),
      content_md5 === null ? "" : content_md5 ? "支持MD5校验" : "不支持MD5校验"
    );
  }
  await h.React.act(async () =>
    h.document.querySelector<HTMLButtonElement>('button[title="编辑"]')!.click()
  );
  await h.React.act(async () =>
    h.document.querySelector<HTMLButtonElement>(".storage-test-button")!.click()
  );
  assert.equal(h.pending[0]!.path, "/api/admin/storage/test");
  assert.deepEqual(JSON.parse(String(h.pending[0]!.body)), { slug: "archive" });
  await h.respond(0, { ok: true });
  assert.deepEqual(
    h.pending.map((request) => request.path),
    [
      "/api/admin/storage/test", "/api/admin/storage/backends"
    ]
  );
  await h.respond(1, { backends: [{ ...backend, content_md5: true }] });
  await h.React.act(async () => clock.advanceBy(500));
  await h.flush();
  assert.equal(checksum(), "支持MD5校验");
  assert.equal(h.pending.length, 2);
});

test("[Web/后台表单] 本地存储公开 URL 回显、修改保存与清空回退", async (t) => {
  const h = await createConfigStreamHarness(t);
  h.window.scrollTo = () => {};
  const clock = installControlledClock(t, h.window);
  const { StorageBackendModal } =
    await import("../../../packages/web/src/pages/admin/storage/StorageBackendModal.tsx");
  const { ActionFeedbackProvider } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  const backend: StorageBackendAdminDto = {
    slug: "local",
    type: "local",
    public_base_url: "https://images.example.test/pictures",
    display_name: "Local",
    enabled: true,
    is_default: true,
    sort_order: 0,
    image_count: 1,
    ingestion_session_count: 0,
    cleanup_job_count: 0,
    failed_cleanup_job_count: 0,
    exhausted_cleanup_job_count: 0,
    deletion: { action: "blocked", blockers: ["built_in"] }
  };
  const saved: Record<string, unknown>[] = [];
  await h.render(
    h.React.createElement(
      ActionFeedbackProvider,
      null,
      h.React.createElement(StorageBackendModal, {
        target: backend,
        busy: "",
        onClose() {},
        onTest: async () => ({ succeeded: true }),
        onSave: async (slug, payload, creating) => {
          assert.equal(slug, "local");
          assert.equal(creating, false);
          saved.push(payload);
          return { succeeded: true };
        }
      })
    )
  );
  const input = h.document.querySelector<HTMLInputElement>(
    'input[placeholder="https://images.example.com"]'
  )!;
  assert.equal(input.value, backend.public_base_url);
  for (const publicBaseUrl of ["https://new-images.example.test", ""]) {
    await h.React.act(async () => inputText(h.window, input, publicBaseUrl));
    await h.React.act(async () =>
      dispatchDomEvent(h.window, h.document.querySelector("form")!, "submit")
    );
    await clock.advanceBy(500);
    await h.flush();
    assert.deepEqual(saved.at(-1), { display_name: "Local", public_base_url: publicBaseUrl });
    assert.equal(input.value, publicBaseUrl);
  }
  assert.equal(saved.length, 2);
});

for (const kind of ["user", "storage"] as const) {
  test(`[Web/后台表单] ${kind} 删除经过最终确认，取消重置且失败后重新确认`, async (t) => {
    const h = await createConfigStreamHarness(t);
    h.window.scrollTo = () => {};
    const clock = installControlledClock(t, h.window);
    const Component = await (
      kind === "user"
        ? import("../../../packages/web/src/pages/admin/users/UserAdmin.tsx").then(
            (module) => module.UserAdmin
          )
        : import("../../../packages/web/src/pages/admin/storage/StorageSettings.tsx").then(
            (module) => module.StorageSettings
          )
    );
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { ActionFeedbackProvider } =
      await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } }
    });
    t.after(() => client.clear());
    const backend = {
      slug: "archive",
      sort_order: -1,
      display_name: "Archive",
      type: "local",
      enabled: false,
      public_base_url: "",
      is_default: false,
      image_count: 0,
      ingestion_session_count: 0,
      cleanup_job_count: 0,
      failed_cleanup_job_count: 0,
      exhausted_cleanup_job_count: 0,
      deletion: { action: "delete", blockers: [] }
    } satisfies StorageBackendAdminDto;
    const data =
      kind === "user"
        ? { items: [
            { username: "founder", role: "super" },
            { username: "colleague", role: "admin" },
            { username: "site-manager", role: "admin" },
            { username: "reviewer", role: "image" }
          ] }
        : { backends: [backend] };
    if ("items" in data && data.items) {
      client.setQueryData([...queryKeys.users, "super"], data);
      client.setQueryData([...queryKeys.users, "admin"], {
        items: data.items.filter((user) => user.role !== "super")
      });
    } else {
      client.setQueryData(queryKeys.storageBackends, data);
    }
    const { MemoryRouter } = await import("react-router");
    const { AuthSessionProvider } = await import("../../../packages/web/src/hooks/useAuthSession.tsx");
    client.setQueryData(queryKeys.me, {
      authenticated: true, username: "site-manager", role: "admin", permissions: ["users.manage"]
    });
    await h.render(
      h.React.createElement(
        QueryClientProvider,
        { client },
        h.React.createElement(MemoryRouter, { initialEntries: ["/admin"] },
          h.React.createElement(AuthSessionProvider, null,
            h.React.createElement(ActionFeedbackProvider, null, h.React.createElement(Component))
          )
        )
      )
    );
    if (kind === "user") {
      const deleteButtons = () => h.document.querySelectorAll('button[title="删除管理员"]');
      const createMenu = () => h.document.querySelector<HTMLButtonElement>('[aria-label="更多新建方式"]');
      assert.equal(deleteButtons().length, 1);
      const cardFor = (name: string) => h.document.querySelector(`input[title="${name}"]`)?.closest(".user-card");
      assert.equal(cardFor("founder"), undefined);
      const ownPassword = () => h.document.querySelector<HTMLButtonElement>('button[title="修改自己的密码"]')!;
      const selfCard = ownPassword().closest(".user-card")!;
      assert.equal(selfCard, cardFor("site-manager"));
      assert.equal(ownPassword().disabled, false);
      assert.ok(selfCard.querySelector('[title="不能删除"] > button:disabled'));
      const colleague = cardFor("colleague")!;
      assert.ok(colleague.querySelector('button[title="重置密码"]:disabled'));
      assert.ok(colleague.querySelector('button[title="不能删除"]:disabled'));
      assert.ok(cardFor("reviewer")!.querySelector('button[title="重置密码"]:enabled'));
      assert.ok(cardFor("reviewer")!.querySelector('button[title="删除管理员"]:enabled'));
      assert.equal(createMenu(), null);
      await h.React.act(async () => {
        client.setQueryData(queryKeys.me, {
          authenticated: true, username: "founder", role: "super",
          permissions: ["users.manage", "users.manage_site_admins"]
        });
      });
      await h.flush();
      assert.equal(deleteButtons().length, 3);
      assert.equal(ownPassword().closest(".user-card"), cardFor("founder"));
      assert.ok(ownPassword().closest(".user-card")!.querySelector('[title="不能删除"] > button:disabled'));
      assert.match(h.document.querySelector('button[type="submit"]')!.textContent!, /新建图片管理员/);
      const primary = h.document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      assert.equal(primary.disabled, true);
      assert.equal(createMenu()!.disabled, true);
      await h.React.act(async () => createMenu()!.click());
      assert.equal(h.document.querySelector('[role="menu"]'), null);
      const username = h.document.querySelector<HTMLInputElement>('[placeholder="用户名"]')!;
      await h.React.act(async () => {
        inputText(h.window, username, " new-account ");
        inputText(h.window, h.document.querySelector<HTMLInputElement>('input[type="password"]')!, "NewAccount123");
      });
      assert.equal(username.getAttribute("aria-invalid"), "false");
      assert.equal(primary.disabled, false);
      assert.equal(createMenu()!.disabled, false);
      await h.React.act(async () => createMenu()!.click());
      const alternate = h.document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
      assert.equal(alternate.textContent, "新建站点管理员");
      assert.equal(alternate.disabled, false);
      await h.React.act(async () => {
        dispatchDomEvent(h.window, h.document, "keydown", { key: "Escape" });
      });
    }
    const entry = () =>
      h.document.querySelector<HTMLButtonElement>(
        kind === "user" ? '.user-card:last-child button[title="删除管理员"]' : ".storage-card-actions .danger-button"
      )!;
    const dialog = () => h.document.querySelector<HTMLFormElement>(".confirm-dialog form")!;
    const confirm = () => dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const submit = async () =>
      h.React.act(async () => dispatchDomEvent(h.window, dialog(), "submit"));
    const cancel = async () => {
      await h.React.act(async () =>
        dialog().querySelector<HTMLButtonElement>('button[type="button"]')!.click()
      );
      await h.React.act(async () =>
        dispatchDomEvent(h.window, h.document.querySelector(".confirm-dialog")!, "animationend")
      );
      await h.flush();
    };
    await h.React.act(async () => entry().click());
    assert.equal(confirm().getAttribute("aria-pressed"), "false");
    await submit();
    assert.equal(confirm().getAttribute("aria-pressed"), "true");
    assert.equal(h.pending.length, 0, "首次确认只进入最终确认，不提交删除");
    await h.React.act(async () => dispatchDomEvent(h.window, confirm(), "focusout"));
    assert.equal(confirm().getAttribute("aria-pressed"), "false");
    await submit();
    await cancel();
    assert.equal(h.pending.length, 0, "取消不提交删除");
    await h.React.act(async () => entry().click());
    assert.equal(confirm().getAttribute("aria-pressed"), "false", "重新打开从初始确认开始");
    await submit();
    await submit();
    const deletePath =
      kind === "user"
        ? "/api/admin/users/reviewer/delete"
        : "/api/admin/storage/backends/archive/delete";
    assert.equal(h.pending[0].path, deletePath);
    assert.equal(confirm().hasAttribute("disabled"), true);
    await h.respond(0, { error: "delete_failed" }, 500);
    if (kind === "storage") await h.respond(1, data);
    await clock.advanceBy(500);
    await h.flush();
    assert.equal(confirm().hasAttribute("disabled"), false);
    const beforeRetry = h.pending.length;
    await submit();
    assert.equal(h.pending.length, beforeRetry, "失败重试仍需最终确认");
    assert.equal(confirm().getAttribute("aria-pressed"), "true");
    await submit();
    assert.equal(h.pending[beforeRetry].path, deletePath);
    await h.respond(beforeRetry, { ok: true });
    await h.respond(beforeRetry + 1, kind === "user" ? { items: [] } : { backends: [] });
    await clock.advanceBy(500);
    await h.flush();
    await h.React.act(async () =>
      dispatchDomEvent(h.window, h.document.querySelector(".confirm-dialog")!, "animationend")
    );
    assert.equal(h.document.querySelector(".confirm-dialog"), null, "成功后关闭确认窗口");
  });
}

test("[Web/后台表单] 词条两种视图按字段保护 dirty，clean 跟随权威且成功保存立即归于 clean", async (t) => {
  const h = await createConfigStreamHarness(t);
  const clock = installControlledClock(t, h.window);
  const { VocabularyAdminItem } =
    await import("../../../packages/web/src/pages/admin/vocabulary/VocabularyAdminItem.tsx");
  const { useActionFeedbackTarget } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  // 词条的排序输入把提示投递到所在页面的反馈目标；本用例不触发排序提示，由宿主提供稳定目标。
  function Item(props: Omit<Parameters<typeof VocabularyAdminItem>[0], "sortFeedbackTarget">) {
    const sortFeedbackTarget = useActionFeedbackTarget();
    return h.React.createElement(VocabularyAdminItem, { ...props, sortFeedbackTarget });
  }
  for (const kind of ["themes", "tags", "authors"] as const) {
    let item: {
      slug: string;
      display_name: string;
      image_count: number;
      link: string;
      sort_order: number;
    } = {
      slug: kind,
      sort_order: 0,
      display_name: "old",
      image_count: 1,
      link: "https://example.com/old"
    };
    let refreshFails = false;
    const props = {
      kind,
      onChanged: async () => {
        if (refreshFails) throw Error("refresh failed");
      },
      onDelete() {},
      onError() {},
      sortBusy: false,
      onSortSave: async (value: number) => value
    } as const;
    let viewMode: "card" | "list" = "card";
    const columns: VocabularyColumnId[] = ["slug", "display", ...(kind === "authors" ? ["link" as const] : []), "count", "sort", "actions"];
    const render = async () =>
      h.render(h.React.createElement(Item, { ...props, item, columns, viewMode }));
    await render();
    const display = () => h.document.querySelector<HTMLInputElement>(".vocabulary-display-input")!;
    const change = async (value: string) =>
      h.React.act(async () => {
        inputText(h.window, display(), value);
        await Promise.resolve();
      });
    item = { ...item, display_name: "fresh" };
    await render();
    assert.equal(display().value, "fresh");
    await change(" mine ");
    viewMode = "list";
    item = { ...item, display_name: "remote", link: "https://example.com/fresh" };
    await render();
    assert.equal(display().value, " mine ");
    if (kind === "authors")
      assert.equal(
        h.document.querySelector<HTMLInputElement>(".vocabulary-link-input")!.value,
        item.link
      );
    const save = h.document.querySelector<HTMLButtonElement>(".vocabulary-action-button")!;
    refreshFails = true;
    await h.React.act(async () => save.click());
    const requestIndex = h.pending.length - 1;
    await h.respond(
      requestIndex,
      kind === "authors" ? { item: { ...item, display_name: "mine" } } : { ok: true }
    );
    await h.React.act(async () => clock.advanceBy(500));
    assert.equal(display().value, "mine");
    // Props stay stale after failed refresh; the next authority update should still replace clean saved input.
    item = { ...item, display_name: "new authority" };
    await render();
    assert.equal(display().value, "new authority");
    await change("unsaved");
    item = { ...item, slug: kind + "-other", display_name: "replacement" };
    await render();
    assert.equal(display().value, "replacement");
    await h.render(null);
  }
});
test("[Web/后台表单] 词条图标在视图切换中保留保存状态、失败草稿与删除权限", async (t) => {
  const h = await createConfigStreamHarness(t);
  const clock = installControlledClock(t, h.window);
  const { VocabularyAdminItem } = await import("../../../packages/web/src/pages/admin/vocabulary/VocabularyAdminItem.tsx");
  const { useActionFeedbackTarget } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  function Item(props: Omit<Parameters<typeof VocabularyAdminItem>[0], "sortFeedbackTarget">) {
    const sortFeedbackTarget = useActionFeedbackTarget();
    return h.React.createElement(VocabularyAdminItem, { ...props, sortFeedbackTarget });
  }
  for (const kind of ["themes", "tags", "authors"] as const) {
    const item = { slug: kind, display_name: "before", link: "", image_count: 0, sort_order: 1 };
    const columns: VocabularyColumnId[] = ["slug", "display", ...(kind === "authors" ? ["link" as const] : []), "count", "sort", "actions"];
    let deleted = 0;
    let errors = 0;
    const render = (viewMode: "card" | "list", canDelete = true) => h.render(h.React.createElement(Item, {
      kind, item, columns, viewMode, canDelete, sortBusy: false,
      onChanged() {}, onDelete() { deleted++; }, onError() { errors++; }, onSortSave: async (value) => value
    }));
    const action = () => h.document.querySelector<HTMLButtonElement>(".vocabulary-action-button");
    const input = () => h.document.querySelector<HTMLInputElement>(".vocabulary-display-input")!;
    const edit = (value: string) => h.React.act(async () => inputText(h.window, input(), value));
    const click = () => h.React.act(async () => action()!.click());
    await render("card", false);
    assert.equal(action(), null);
    await edit(" changed ");
    assert.match(action()!.getAttribute("aria-label")!, /^保存/);
    await render("list", false);
    assert.equal(input().value, " changed ");
    await click();
    const request = h.pending.length - 1;
    assert.deepEqual(JSON.parse(String(h.pending[request]!.body)), kind === "authors"
      ? { display_name: "changed", link: "" } : { display_name: "changed" });
    await render("card", false);
    assert.equal(action()!.classList.contains("is-pending"), true);
    assert.equal(input().disabled, true);
    await click();
    assert.equal(h.pending.length, request + 1);
    await h.respond(request, { error: "save_failed" }, 500);
    await h.React.act(async () => clock.advanceBy(500));
    assert.equal(errors, 1);
    assert.equal(input().value, " changed ");
    assert.equal(action()!.classList.contains("is-error"), true);
    await click();
    await h.respond(request + 1, kind === "authors" ? { item: { ...item, display_name: "changed" } } : { ok: true });
    await h.React.act(async () => clock.advanceBy(500));
    await render("list");
    assert.equal(action()!.classList.contains("is-success"), true);
    assert.equal(action()!.disabled, true);
    await click();
    assert.equal(deleted, 0, "成功反馈不能误触删除");
    await edit("next");
    assert.equal(action()!.classList.contains("is-idle"), true);
    assert.match(action()!.getAttribute("aria-label")!, /^保存/);
    await click();
    await h.respond(request + 2, kind === "authors" ? { item: { ...item, display_name: "next" } } : { ok: true });
    await h.React.act(async () => clock.advanceBy(500));
    await h.React.act(async () => clock.advanceBy(3_000));
    assert.match(action()!.getAttribute("aria-label")!, /^删除/);
    await click();
    assert.equal(deleted, 1);
    await render("card", false);
    assert.equal(action(), null);
    await h.render(null);
  }
});

test("[Web/后台表单] 站点配置完整草稿支持保存与重载确认，并在超时、失败和卸载后收口", async (t) => {
  const h = await createConfigStreamHarness(t);
  h.window.scrollTo = () => {};
  const clock = installControlledClock(t, h.window);
  const { SettingsPage } =
    await import("../../../packages/web/src/pages/admin/settings/SettingsPage.tsx");
  const { appConfig } = await import("../../../packages/shared/src/app-config.ts");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  t.after(() => client.clear());
  const originalTimeout = AbortSignal.timeout;
  let deadline = new AbortController();
  AbortSignal.timeout = (ms) => {
    assert.equal(ms, 15_000);
    deadline = new AbortController();
    return deadline.signal;
  };
  t.after(() => {
    AbortSignal.timeout = originalTimeout;
  });
  const { ActionFeedbackProvider } =
    await import("../../../packages/web/src/components/feedback/ActionFeedbackRegion.tsx");
  let settings = structuredClone(appConfig.runtimeDefaults) as RuntimeConfig;
  client.setQueryData(queryKeys.runtimeConfig, { config: settings, settings, revision: settings.site.header_name.padEnd(43, "_") });
  // linkedom has no layout: the cards stay in one column in declared order.
  t.after(installProperties(globalThis, {
    getComputedStyle: () => ({ gridTemplateColumns: "none", rowGap: "normal" })
  }));
  await h.render(
    h.React.createElement(
      QueryClientProvider,
      { client },
      h.React.createElement(ActionFeedbackProvider, null, h.React.createElement(SettingsPage))
    )
  );
  const input = () =>
    h.document.querySelector<HTMLInputElement>('input[aria-label="页头名称"]')!;
  const titleInput = () =>
    h.document.querySelector<HTMLInputElement>('input[aria-label="网页标题"]')!;
  const edit = async (value: string) =>
    h.React.act(async () => {
      inputText(h.window, input(), value);
      await Promise.resolve();
    });
  const publish = async (name: string) => {
    settings = { ...settings, site: { ...settings.site, header_name: name } };
    await h.React.act(async () => client.setQueryData(queryKeys.runtimeConfig, { config: settings, settings, revision: settings.site.header_name.padEnd(43, "_") }));
    await h.flush();
  };
  const save = () =>
    [...h.document.querySelectorAll<HTMLButtonElement>(".settings-head-actions button")].at(-1)!;
  const locked = () => h.document.querySelector("fieldset")!.hasAttribute("disabled");
  await publish("fresh");
  assert.equal(input().value, "fresh");
  await edit("unsaved");
  await publish("background");
  assert.equal(input().value, "unsaved");
  await h.React.act(async () => {
    inputText(h.window, titleInput(), "独立标题草稿");
    await Promise.resolve();
  });
  const assetsInput = h.document.querySelector<HTMLInputElement>(
    'input[aria-label="静态资源公开 URL"]'
  )!;
  const sizeTrigger = h.document.querySelector<HTMLButtonElement>('[aria-label="随机图默认尺寸"]')!;
  assert.equal(assetsInput.value, "");
  await h.React.act(async () => sizeTrigger.click());
  const thumbOption = [...h.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (element) => element.textContent?.includes("小图")
  )!;
  assert.ok(thumbOption);
  await h.React.act(async () => thumbOption.click());
  await h.React.act(async () => {
    inputText(h.window, assetsInput, "https://asset.example.com///static///");
    await Promise.resolve();
  });
  const origins = h.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="额外允许来源"]')!;
  await h.React.act(async () => {
    inputText(h.window, origins, "https://embed.example.org\n\n https://*.example.net ");
    dispatchDomEvent(h.window, origins, "focusout");
  });
  const delay = h.document.querySelector<HTMLInputElement>('input[aria-label="微博请求间隔（秒）最大值"]')!;
  await h.React.act(async () => {
    inputText(h.window, delay, "12");
    dispatchDomEvent(h.window, delay, "focusout");
  });
  const number = h.document.querySelector<HTMLInputElement>('input[aria-label="概览最近上传展示数量"]')!;
  await h.React.act(async () => {
    inputText(h.window, number, "47");
    await Promise.resolve();
  });
  Object.defineProperty(h.document, "activeElement", { configurable: true, get: () => number });
  number.blur = () => {
    dispatchDomEvent(h.window, number, "focusout", { relatedTarget: null });
  };
  await h.React.act(async () => {
    save().click();
    save().click();
  });
  assert.equal(
    JSON.parse(String(h.pending[0].body)).config.admin.recent_uploads,
    47,
    "锁定前同步结算数字输入，提交当前可见值"
  );
  assert.equal(JSON.parse(String(h.pending[0].body)).config.site.title, "独立标题草稿");
  assert.equal(JSON.parse(String(h.pending[0].body)).config.site.header_name, "unsaved");
  assert.equal(JSON.parse(String(h.pending[0].body)).config.site.random_size, "small");
  assert.equal(
    JSON.parse(String(h.pending[0].body)).config.site.assets_base_url,
    "https://asset.example.com///static///"
  );
  assert.equal(JSON.parse(String(h.pending[0].body)).revision, "fresh".padEnd(43, "_"), "后台刷新不能替换草稿原始版本");
  const submitted = JSON.parse(String(h.pending[0].body)).config as RuntimeConfig;
  assert.deepEqual(submitted.embed.allowed_origins, ["https://embed.example.org", "https://*.example.net"]);
  assert.deepEqual(submitted.weibo.request_delay_seconds, [settings.weibo.request_delay_seconds[0], 12]);
  assert.deepEqual(submitted.normalize, settings.normalize, "完整保存保留未编辑的图片处理设置");
  assert.deepEqual(submitted.security, settings.security, "完整保存保留未编辑的登录与限流设置");
  delete (h.document as any).activeElement;
  assert.equal(h.pending.length, 1);
  assert.equal(locked(), true);
  assert.ok(
    [...h.document.querySelectorAll(".select-trigger")].every((element) =>
      element.hasAttribute("disabled")
    )
  );
  await edit("blocked");
  assert.equal(input().value, "unsaved");
  await h.React.act(async () => {
    deadline.abort(new DOMException("timed out", "TimeoutError"));
    await Promise.resolve();
    await clock.advanceBy(499);
    assert.equal(locked(), true, "最短反馈期限前保持保存锁定");
    await clock.advanceBy(1);
  });
  assert.equal(locked(), false);
  assert.equal(input().value, "unsaved");
  assert.match(h.document.querySelector('[role="alert"]')!.textContent!, /超时/);
  await edit("normalized input ");
  await h.React.act(async () => save().click());
  const savedConfig = { ...settings, site: { ...settings.site, header_name: "normalized input" } };
  const successfulSave = h.respond(1, { config: savedConfig, settings: savedConfig, revision: "s".repeat(43) });
  await Promise.resolve();
  await clock.advanceBy(499);
  assert.equal(locked(), true, "成功反馈期限前保持保存锁定");
  await clock.advanceBy(1);
  await successfulSave;
  assert.equal(input().value, "normalized input");
  assert.equal(locked(), false);
  assert.equal(h.pending.length, 2, "成功响应直接发布配置，无 GET 回读");
  await publish("after save");
  assert.equal(input().value, "after save");
  await edit("retain after failure");
  await h.React.act(async () => save().click());
  const failedSave = h.respond(2, { error: "配置已更新，草稿已保留", code: "config_revision_conflict" }, 409);
  await Promise.resolve();
  await clock.advanceBy(499);
  assert.equal(locked(), true, "失败反馈期限前保持保存锁定");
  await clock.advanceBy(1);
  await failedSave;
  assert.equal(locked(), false);
  assert.equal(input().value, "retain after failure");
  assert.match(h.document.querySelector('[role="alert"]')!.textContent!, /草稿已保留/);
  const reload = () => h.document.querySelector<HTMLButtonElement>(".settings-head-actions button")!;
  const dialog = () => h.document.querySelector<HTMLFormElement>(".confirm-dialog form")!;
  const finishDialog = async () => {
    await h.React.act(async () =>
      dispatchDomEvent(h.window, h.document.querySelector(".confirm-dialog")!, "animationend")
    );
    await h.flush();
  };
  const submitConfirmation = () =>
    h.React.act(async () => dispatchDomEvent(h.window, dialog(), "submit"));
  await h.React.act(async () => reload().click());
  assert.match(dialog().textContent!, /未保存的修改/);
  assert.equal(h.pending.length, 3, "重载脏草稿先等待确认");
  await h.React.act(async () => dialog().querySelector<HTMLButtonElement>('button[type="button"]')!.click());
  await finishDialog();
  assert.equal(input().value, "retain after failure", "取消重载保留草稿");
  assert.equal(locked(), false);
  await h.React.act(async () => reload().click());
  await submitConfirmation();
  assert.equal(h.pending[3].path, "/api/admin/settings/reload");
  settings = { ...settings, site: { ...settings.site, header_name: "from file" } };
  await h.respond(3, { config: settings, settings, revision: settings.site.header_name.padEnd(43, "_") });
  await clock.advanceBy(500);
  await h.flush();
  await finishDialog();
  assert.equal(input().value, "from file");
  assert.equal(h.pending.length, 4, "重载响应直接发布配置，无额外读取");
  const domain = h.document.querySelector<HTMLInputElement>('input[aria-label="主站域名"]')!;
  await h.React.act(async () => inputText(h.window, domain, "new.example.org"));
  await h.React.act(async () => save().click());
  assert.ok(dialog());
  assert.equal(h.pending.length, 4, "域名变化确认后才提交");
  await submitConfirmation();
  assert.equal(JSON.parse(String(h.pending[4].body)).config.site.domain, "new.example.org");
  settings = { ...settings, site: { ...settings.site, domain: "new.example.org" } };
  await h.respond(4, { config: settings, settings, revision: settings.site.header_name.padEnd(43, "_") });
  await clock.advanceBy(500);
  await h.flush();
  await finishDialog();
  const additionalDomains = h.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="附加站点域名"]')!;
  for (const domains of [["alternate.example.org", "preview.example.org:8443"], []]) {
    await h.React.act(async () => {
      inputText(h.window, additionalDomains, domains.length ? ` ${domains.join("\n\n")} ` : "");
      dispatchDomEvent(h.window, additionalDomains, "focusout");
    });
    const requestIndex: number = h.pending.length;
    await h.React.act(async () => save().click());
    assert.ok(dialog());
    assert.equal(h.pending.length, requestIndex, "增删附加域名都须确认后提交");
    await submitConfirmation();
    assert.deepEqual(JSON.parse(String(h.pending[requestIndex].body)).config.site.additional_domains, domains);
    settings = { ...settings, site: { ...settings.site, additional_domains: domains } };
    await h.respond(requestIndex, { config: settings, settings, revision: settings.site.header_name.padEnd(43, "_") });
    await clock.advanceBy(500);
    await h.flush();
    await finishDialog();
    assert.equal(additionalDomains.value, domains.join("\n"));
  }
  await edit("leave during save");
  await h.React.act(async () => save().click());
  await h.render(null);
  assert.equal(h.pending.at(-1)!.signal?.aborted, true);
});
test("[Web/后台表单] 词表首份请求尚未完成时新词条提交隔离旧响应", async () => {
  const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  let resolveOld!: (value: IngestionVocabularyDto) => void;
  let calls = 0;
  const old = { themes: [], authors: [], tags: [] } as IngestionVocabularyDto;
  const fresh = { ...old, tags: [{ slug: "new", display_name: "new" }] } as IngestionVocabularyDto;
  const observer = new QueryObserver(client, {
    queryKey: queryKeys.ingestionVocabulary,
    queryFn: () =>
      ++calls === 1
        ? new Promise<IngestionVocabularyDto>((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve(fresh)
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const refresh = invalidateImageDataAfterMetadataSave(
      client,
      [{ id: "image", tags: ["new"] }],
      []
    );
    resolveOld(old);
    await refresh;
    assert.deepEqual(client.getQueryData(queryKeys.ingestionVocabulary), fresh);
    assert.equal(calls, 2);
  } finally {
    unsubscribe();
    client.clear();
  }
});
test("[Web/后台表单] 单项服务端状态桶覆盖等待、执行、重复待决和全部终态", async () => {
  const { ingestionStatusSummary } =
    await import("../../../packages/web/src/pages/admin/ingestion/queue/model/ingestion-status-summary.ts");
  const cases = [
    ["queued", false, false, "waiting"],
    ["received", false, false, null],
    ["downloading", false, false, "running"],
    ["preparing", false, false, "running"],
    ["preparing", false, true, null],
    ["ready", false, false, "ready"],
    ["ready", true, false, "duplicate_pending"],
    ["committing", false, false, "committing"],
    ["resolving", false, false, "resolving"],
    ["completed", true, true, "completed"],
    ["failed", true, true, "failed"]
  ] as const;
  for (const [status, duplicate, waiting, bucket] of cases) {
    const summary = ingestionStatusSummary(status, duplicate, waiting);
    assert.equal(summary.total, 1);
    assert.equal(summary.unfinished, status === "completed" ? 0 : 1);
    const { total, unfinished, ...buckets } = summary;
    assert.deepEqual(
      Object.entries(buckets).filter(([, value]) => value),
      bucket ? [[bucket, 1]] : []
    );
  }
});
