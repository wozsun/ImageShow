import "../support/web-environment.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseHTML } from "linkedom";
import {
  Container,
  Graphics,
  Point,
  Texture,
  type FederatedPointerEvent,
  type Rectangle,
  type Renderer
} from "pixi.js";
import {
  emptyGalleryFilters,
  showModeFromSearchParams,
  publicImageOrderFromSearchParams,
  updateImageBrowseSearchParams
} from "../../../packages/web/src/lib/gallery/gallery-query.ts";
import {
  showCardRect,
  showRectsIntersect,
  showViewportWindow,
  type ShowResidencePolicy
} from "../../../packages/web/src/pages/show/show-layout.ts";
import { ShowDataPool } from "../../../packages/web/src/pages/show/show-data-pool.ts";
import { ShowWindowController } from "../../../packages/web/src/pages/show/show-window-controller.ts";
import {
  clampShowFloatSizeIndex,
  clampShowWaterfallColumns,
  defaultShowFloatSizeIndex,
  largerShowWaterfallImages,
  showFloatSizeStepCount,
  showFloatStepSide,
  showWaterfallDensity,
  smallerShowWaterfallImages
} from "../../../packages/web/src/pages/show/pixi/show-pixi-layout.ts";
import { ShowPixiCamera } from "../../../packages/web/src/pages/show/pixi/show-pixi-camera.ts";
import { ShowPixiFloatScene } from "../../../packages/web/src/pages/show/pixi/show-pixi-float-scene.ts";
import { ShowPixiWaterfallScene } from "../../../packages/web/src/pages/show/pixi/show-pixi-waterfall-scene.ts";
import {
  ShowPixiRuntime,
  WebGLUnavailableError,
  showPixiTextureCacheOptions
} from "../../../packages/web/src/pages/show/pixi/show-pixi-runtime.ts";
import type { ShowPixiTextureCache } from "../../../packages/web/src/pages/show/pixi/show-pixi-texture-cache.ts";
import type { ShowPixiVisibleItem } from "../../../packages/web/src/pages/show/pixi/show-pixi-types.ts";
import type { ShowImageCardDto } from "../../../packages/shared/src/browser.ts";
import {
  createPublicNavigationHarness,
  editableImage,
  createConfigStreamHarness
} from "../support/web-test-context.ts";
import { installProperties } from "../support/property-descriptors.ts";
import { dispatchDomEvent } from "../support/dom-events.ts";
import {
  imageMatchesFilters,
  shuffledImageBatch
} from "../../../packages/web/src/lib/gallery/image-browse.ts";
import { imageBatchTier } from "../../../packages/web/src/lib/gallery/image-browse.ts";
import { showInitialBatchLimit } from "../../../packages/web/src/pages/show/show-browse.ts";
import { installControlledClock } from "../support/controlled-clock.ts";

function showImages(count: number): ShowImageCardDto[] {
  return Array.from({ length: count }, (_, index) => ({id: `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,title: `Image ${index}`,width: index % 2 ? 1600 : 900,height: index % 2 ? 900 : 1600,base_url:"/images"}));
}
function createCameraTestElement(width = 800, height = 600) {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  const capturedPointers = new Set<number>();
  const element = {
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      const entries = listeners.get(type) ?? new Set();
      entries.add(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      listeners.get(type)?.delete(listener);
    },
    getBoundingClientRect: () => ({
      bottom: height,
      height,
      left: 0,
      right: width,
      top: 0,
      width,
      x: 0,
      y: 0,
      toJSON: () => ({})
    }),
    hasPointerCapture: (pointerId: number) => capturedPointers.has(pointerId),
    releasePointerCapture: (pointerId: number) => capturedPointers.delete(pointerId),
    setPointerCapture: (pointerId: number) => capturedPointers.add(pointerId)
  } as unknown as HTMLElement;
  return {
    element,
    emit(type: string, values: Record<string, unknown>) {
      let prevented = false;
      const event = {
        button: 0,
        cancelable: true,
        clientX: 0,
        clientY: 0,
        deltaMode: 0,
        deltaX: 0,
        deltaY: 0,
        pointerId: 1,
        pointerType: "mouse",
        preventDefault: () => {
          prevented = true;
        },
        timeStamp: 0,
        ...values
      };
      for (const listener of listeners.get(type) ?? []) listener(event);
      return prevented;
    },
    listenerCount: () => [...listeners.values()].reduce(
      (total, entries) => total + entries.size,
      0
    )
  };
}
function installPixiPaletteFixture(t: TestContext) {
  // Exercise the production palette using its real CSS values. Geometry tests
  // do not need a GPU, but cards now correctly share the browser color owner.
  const css = ["semantic-colors.css", "gallery-semantic-colors.css"]
    .map((name) => readFileSync(`packages/web/src/styles/${name}`, "utf8"))
    .join("\n");
  const tokens = new Map(
    [...css.matchAll(/(--[\w-]+):\s*([^;]+);/gu)]
      .map((match) => [match[1], match[2].trim()])
  );
  const globals = {
    document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: (key: string) => tokens.get(key) ?? "" })
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
}
function createFloatSceneHarness(
  t: TestContext,
  {
    width = 1440,
    height = 900,
    sizeIndex = defaultShowFloatSizeIndex,
    count = 700,
    hasMore = count > 500
  }: {
    width?: number;
    height?: number;
    sizeIndex?: number;
    count?: number;
    hasMore?: boolean;
  } = {}
) {
  installPixiPaletteFixture(t);
  const dpr = Object.getOwnPropertyDescriptor(globalThis, "devicePixelRatio");
  Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1 });
  t.after(() => {
    if (dpr) Object.defineProperty(globalThis, "devicePixelRatio", dpr);
    else delete (globalThis as Record<string, unknown>).devicePixelRatio;
  });
  type Acquisition = {
    key: string;
    active: boolean;
    shared: boolean;
    readyAtAcquire: boolean;
    notify: Parameters<ShowPixiTextureCache["acquire"]>[2];
  };
  const acquisitions: Acquisition[] = [];
  const ready = new Set<string>();
  const cache = {
    acquire(
      url: string,
      lod: Parameters<ShowPixiTextureCache["acquire"]>[1],
      notify: Acquisition["notify"]
    ) {
      const key = `${url}:${lod.pixelWidth}x${lod.pixelHeight}`;
      const acquisition: Acquisition = {
        key,
        active: true,
        shared: acquisitions.some((entry) => entry.active && entry.key === key),
        readyAtAcquire: ready.has(key),
        notify
      };
      acquisitions.push(acquisition);
      if (ready.has(key))
        queueMicrotask(() => {
          if (acquisition.active) notify(Texture.EMPTY, false, 0);
        });
      return {
        release: () => {
          acquisition.active = false;
        }
      };
    },
    prefetchSources: () => undefined
  } as unknown as ShowPixiTextureCache;
  let visibleItems: readonly ShowPixiVisibleItem[] = [];
  let requests = 0;
  let pointerY = height / 2;
  let pointerTime = 0;
  const movements: number[] = [];
  const movementPointerTypes: Array<string | undefined> = [];
  const target = createCameraTestElement(width, height);
  const scene = new ShowPixiFloatScene({
    width,
    height,
    sizeIndex,
    images: showImages(count),
    hasMore,
    dataKey: "desktop-float",
    order: "latest",
    inputElement: target.element,
    textureCache: cache,
    // Geometry/stream tests never create a renderer or open the browser.
    renderer: {} as Renderer,
    running: false,
    reducedMotion: false,
    speed: 28,
    onNeedImages: () => {
      requests += 1;
    },
    onOpen: () => undefined,
    onVisibleItems: (items) => {
      visibleItems = items;
    },
    onSizeIndexChange: (index) => index,
    onManualVerticalMovement: (delta, pointerType) => {
      movements.push(delta);
      movementPointerTypes.push(pointerType);
    }
  });
  scene.update(0);
  t.after(() => {
    scene.destroy();
    scene.destroy();
    assert.equal(target.listenerCount(), 0);
    assert.equal(acquisitions.filter((entry) => entry.active).length, 0);
    assert.deepEqual(visibleItems, []);
  });
  return {
    scene,
    target,
    visibleItems: () => visibleItems,
    acquisitions,
    movements,
    movementPointerTypes,
    requests: () => requests,
    activeLeases: () => acquisitions.filter((entry) => entry.active),
    resolveTextures() {
      for (const entry of acquisitions) {
        if (!entry.active) continue;
        ready.add(entry.key);
        entry.notify(Texture.EMPTY, false, 0);
      }
    },
    advance(frames: number) {
      for (let frame = 0; frame < frames; frame += 1) scene.update(16);
    },
    dragBy(delta: number) {
      if (scene.stats().activePointers === 0) {
        target.emit("pointerdown", { clientY: pointerY, timeStamp: pointerTime });
      }
      pointerY += delta;
      pointerTime += 16;
      target.emit("pointermove", { clientY: pointerY, timeStamp: pointerTime });
      scene.update(16);
    }
  };
}
function floatCardPositions(scene: ShowPixiFloatScene) {
  return scene.root.children.map((root) => {
    const bounds = root.hitArea as Rectangle;
    return {
      root,
      x: root.x,
      y: root.y,
      width: bounds.width,
      height: bounds.height,
      rotation: root.rotation
    };
  });
}
type TextureRecoveryHarnessOptions = {
  maximumEntries?: number;
  maximumSourceBytes?: number;
  maximumPixels?: number;
  maximumUnreferenced?: number;
  maximumInFlight?: number;
  generateMipmaps?: boolean;
};

async function createTextureRecoveryHarness(
  t: TestContext,
  {
    maximumEntries = 1,
    maximumSourceBytes = 32 * 1_024 * 1_024,
    maximumPixels = maximumEntries * 128 * 128,
    maximumUnreferenced = 0,
    maximumInFlight = 1,
    generateMipmaps = false
  }: TextureRecoveryHarnessOptions = {}
) {
  installPixiPaletteFixture(t);
  const { ShowPixiTextureCache } =
    await import("../../../packages/web/src/pages/show/pixi/show-pixi-texture-cache.ts");
  const { ShowPixiCard, ShowPixiPerspectiveCoordinator } =
    await import("../../../packages/web/src/pages/show/pixi/show-pixi-card.ts");
  const requests: string[] = [];
  const holds = new Map<string, Promise<void>>();
  const statuses = new Map<string, number>();
  let offline = false;
  let decodeFails = false;
  let failurePhase: "headers" | "body" = "headers";
  const globals = {
    window: { location: new URL("https://img.example/show") },
    devicePixelRatio: 1,
    fetch: async (url: string) => {
      requests.push(url);
      await holds.get(url);
      if (offline) {
        if (failurePhase === "headers") throw new TypeError("Failed to fetch");
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("Response interrupted"));
            }
          })
        );
      }
      return new Response(new Blob(["image"]), {
        status: statuses.get(url) ?? (url.includes("missing") ? 404 : 200)
      });
    },
    createImageBitmap: async (_blob: Blob, options: ImageBitmapOptions = {}) => {
      if (decodeFails) throw new Error("Invalid image bytes");
      return { width: options.resizeWidth ?? 128, height: options.resizeHeight ?? 128, close() {} };
    }
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const cache = new ShowPixiTextureCache({
    maximumEntries,
    maximumPixels,
    maximumInFlight,
    maximumUnreferenced,
    maximumSourceBytes,
    generateMipmaps
  });
  const cards: InstanceType<typeof ShowPixiCard>[] = [];
  const coordinator = new ShowPixiPerspectiveCoordinator();
  t.after(() => {
    for (const card of cards) card.destroy();
    cache.destroy();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  return {
    cache,
    requests,
    hold(id: string) {
      const pending = Promise.withResolvers<void>();
      holds.set(`https://textures.example/small/${id.slice(-2)}/${id}.webp`, pending.promise);
      t.after(() => pending.resolve());
      return pending.resolve;
    },
    setOffline(value: boolean, phase: "headers" | "body" = "headers") {
      offline = value;
      failurePhase = phase;
    },
    setStatus(id: string, status: number) {
      statuses.set(`https://textures.example/small/${id.slice(-2)}/${id}.webp`, status);
    },
    setDecodeFailure(value: boolean) {
      decodeFails = value;
    },
    async flush() {
      for (let turn = 0; turn < 200; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (cache.stats().inFlight === 0 && cache.stats().queued === 0) return;
      }
      assert.fail(`纹理队列未收敛: ${JSON.stringify(cache.stats())}`);
    },
    card(
      id: string,
      onOpen: (image: { id: string }, key: string) => void = () => undefined,
      baseUrl = "https://textures.example"
    ) {
      const card = new ShowPixiCard(cache, onOpen, {} as Renderer, coordinator);
      cards.push(card);
      card.assign(
        id,
        {...showImages(1)[0],id,width: 128,height: 128,base_url:baseUrl},
        100,
        100,
        0.04
      );
      return card;
    }
  };
}
const unchangedTextureLods: ShowPixiTextureCache["fitResidentLods"] = (requests) =>
  requests.map(({ lod }) => lod);
// Lets downloads without a completion callback (byte prefetch) finish.
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

const nativeFetch = globalThis.fetch;

test("[Web/展映] HTTP 错误立即中止未结束的响应正文且保留显式恢复分类", async (t) => {
  const closed = Promise.withResolvers<void>();
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(404, { "content-type": "text/plain" });
    response.write("unfinished error response");
    response.on("close", () => closed.resolve());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const h = await createTextureRecoveryHarness(t);
  const restoreFetch = installProperties(globalThis, { fetch: nativeFetch });
  const timeout = setTimeout(() => closed.reject(new Error("错误响应正文仍在传输")), 2_000);
  try {
    const card = h.card("error-body", () => {}, `http://127.0.0.1:${address.port}/image`);
    await closed.promise;
    await h.flush();
    assert.equal(card.isTextureReady, false);
    assert.equal(h.cache.stats().inFlight, 0);
    assert.equal(h.cache.stats().failures, 1);
    h.cache.resumeTransportRequests();
    await h.flush();
    assert.equal(requests, 1, "HTTP 错误不因清理被误归类为联网可重试故障");
  } finally {
    clearTimeout(timeout);
    restoreFetch();
  }
});

function pixiPointerEvent(
  x: number,
  y: number,
  overrides: Partial<
    Pick<FederatedPointerEvent, "button" | "isPrimary" | "pointerId" | "pointerType">
  > = {}
): FederatedPointerEvent {
  return {
    global: new Point(x, y),
    button: 0,
    isPrimary: true,
    pointerId: 1,
    pointerType: "mouse",
    ...overrides
  } as unknown as FederatedPointerEvent;
}

test("[Web/展映] Stage 回调读取已提交版本并保持异步实例生命周期", async (t) => {
  const React = await import("react");
  const { MemoryRouter, useLocation } = await import("react-router");
  const { createRoot } = await import("react-dom/client");
  const { ShowPixiStage } =
    await import("../../../packages/web/src/pages/show/pixi/ShowPixiStage.tsx");
  const { window, document } = parseHTML("<html><body><div id=root></div></body></html>");
  const restore = installProperties(globalThis, {
    window, document, React, location: new URL("https://img.example/embed/show")
  });
  const root = createRoot(document.getElementById("root")!);
  let unmounted = false;
  t.after(async () => {
    if (!unmounted) await React.act(async () => root.unmount());
    restore();
  });
  type Options = Parameters<typeof ShowPixiRuntime.create>[1];
  const creations: {
    host: HTMLElement;
    options: Options;
    ready: ReturnType<typeof Promise.withResolvers<ShowPixiRuntime>>;
    instance: ShowPixiRuntime;
    destroys: number;
  }[] = [];
  t.mock.method(ShowPixiRuntime, "create", (host: HTMLElement, options: Options) => {
    const ready = Promise.withResolvers<ShowPixiRuntime>();
    const creation = {
      host,
      options,
      ready,
      destroys: 0,
      instance: {
        setScene() {},
        setImages() {},
        setClusters() {},
        setWaterfallColumns() {},
        setFloatSizeIndex() {},
        setSpeed() {},
        setRunning() {},
        setDialogOpen() {},
        focusCard() {},
        destroy() {
          creation.destroys++;
        }
      } as unknown as ShowPixiRuntime
    };
    creations.push(creation);
    return ready.promise;
  });
  const calls: { name: string; revision: number; args: unknown[] }[] = [];
  const images = showImages(2);
  const usage: Parameters<Options["onNeedImages"]>[0] = {
    dataKey: "stage",
    activeIds: [images[0].id],
    consumedIds: [],
    available: 1,
    capacity: 800
  };
  const callbacks = (revision: number) => ({
    onColumnsChange: (value: number) => {
      calls.push({ name: "columns", revision, args: [value] });
      return value + revision;
    },
    onFloatSizeIndexChange: (value: number) => {
      calls.push({ name: "float", revision, args: [value] });
      return value + revision;
    },
    onManualVerticalMovement: (delta: number, pointerType?: string) => {
      calls.push({ name: "movement", revision, args: [delta, pointerType] });
    },
    onMotionActiveChange: (active: boolean) => {
      calls.push({ name: "motion", revision, args: [active] });
    },
    onNeedImages: (next: typeof usage) => {
      calls.push({ name: "need", revision, args: [next] });
    },
    onOpen: (image: (typeof images)[number], opener: HTMLElement) => {
      calls.push({ name: "open", revision, args: [image, opener] });
    },
    onUnavailable: () => {
      calls.push({ name: "unavailable", revision, args: [] });
    },
    onClusterFocusChange: (...args: Parameters<Options["onClusterFocusChange"]>) => {
      calls.push({ name: "cluster-focus", revision, args });
    },
    onNeedClusterImages: (key: string, retainedIds: readonly string[]) => {
      calls.push({ name: "cluster-need", revision, args: [key, retainedIds] });
    }
  });
  const pendingRender = Promise.withResolvers<void>();
  let suspended = 0;
  function Block({ active }: { active: boolean }) {
    if (active) {
      suspended++;
      throw pendingRender.promise;
    }
    return null;
  }
  function StageRoute({ children }: { children?: React.ReactNode }) {
    const location = useLocation();
    return React.createElement(
      React.Fragment,
      null,
      React.createElement("output", { "data-route": "" }, location.pathname + location.search),
      location.pathname.endsWith("/show") ? children : null
    );
  }
  const render = (revision: number, blocked = false, key = "current") =>
    root.render(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(
          MemoryRouter,
          { key, initialEntries: ["/embed/show?mode=waterfall&tag=test"] },
          React.createElement(
            React.Suspense,
            { fallback: "pending" },
            React.createElement(
              StageRoute,
              null,
              React.createElement(
                ShowPixiStage,
                {
                  key,
                  galleryHref: "/embed/gallery?tag=test&order=latest",
                  dataKey: "stage",
                  clusterDataKey: "theme:latest:0",
                  clusters: [],
                  dialogOpen: false,
                  floatSizeIndex: 5,
                  images,
                  hasMore: true,
                  order: "latest",
                  running: false,
                  scene: "waterfall",
                  speed: 28,
                  waterfallColumns: 4,
                  ...callbacks(revision)
                },
                React.createElement(Block, { active: blocked })
              )
            )
          )
        )
      )
    );
  const assertCallbacks = async (revision: number) => {
    calls.length = 0;
    const options = creations[0].options;
    await React.act(async () => {
      assert.equal(options.onColumnsChange(3), 3 + revision);
      assert.equal(options.onFloatSizeIndexChange(5), 5 + revision);
      options.onManualVerticalMovement(12, "touch");
      options.onMotionActiveChange(true);
      options.onNeedImages(usage);
      options.onOpen(images[0], "slot");
      options.onClusterFocusChange({ key: "theme:test", name: "测试", total: 2 }, "click");
      options.onNeedClusterImages("theme:test", [images[0].id]);
    });
    assert.deepEqual(
      calls.map(({ name, revision }) => [name, revision]),
      ["columns", "float", "movement", "motion", "need", "open", "cluster-focus", "cluster-need"]
        .map((name) => [name, revision])
    );
    assert.deepEqual(calls[2].args, [12, "touch"]);
    assert.equal(calls[4].args[0], usage);
    assert.equal(calls[5].args[0], images[0]);
    assert.equal(calls[5].args[1], creations[0].host);
    assert.deepEqual(calls[6].args, [{ key: "theme:test", name: "测试", total: 2 }, "click"]);
    assert.deepEqual(calls[7].args, ["theme:test", [images[0].id]]);
  };
  await React.act(async () => render(1));
  assert.equal(creations.length, 1, "Strict Mode 丢弃的 setup 不创建实例");
  await React.act(async () => render(2));
  await assertCallbacks(2);
  await React.act(async () => creations[0].ready.resolve(creations[0].instance));
  await React.act(async () => React.startTransition(() => render(3, true)));
  assert.ok(suspended > 0, "新版本已经渲染但尚未提交");
  await assertCallbacks(2);
  await React.act(async () => render(4));
  assert.equal(creations.length, 1, "回调更新不重建实例");
  await assertCallbacks(4);
  await React.act(async () => {
    creations[0].options.onVisibleItems([{ key: "slot", image: images[0] }]);
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  calls.length = 0;
  const proxy = document.querySelector<HTMLButtonElement>("[data-show-pixi-proxy]")!;
  assert.ok(proxy);
  await React.act(async () => proxy.dispatchEvent(new window.Event("click", { bubbles: true })));
  assert.equal(calls[0].revision, 4);
  assert.equal(calls[0].args[1], proxy, "JSX 键盘代理仍归焦实际按钮");
  await React.act(async () => render(5, false, "late"));
  assert.equal(creations[0].destroys, 1);
  assert.equal(creations.length, 2);
  await React.act(async () => render(6, false, "failure"));
  await React.act(async () => creations[1].ready.resolve(creations[1].instance));
  assert.equal(creations[1].destroys, 1, "过期异步初始化结果被销毁");
  const logged = t.mock.method(console, "error", (..._data: unknown[]) => {});
  const failure = new Error("controlled initialization failure");
  const clock = installControlledClock(t, window as unknown as Window);
  await React.act(async () => creations[2].ready.reject(failure));
  assert.ok(document.querySelector('[role="alert"]'), "初始化失败时显示提示");
  assert.deepEqual(
    calls.filter((call) => call.name === "unavailable").map((call) => call.revision),
    [6],
    "无法启动时以最新版本通知页面一次"
  );
  assert.ok(document.querySelector('a[href="/embed/gallery?tag=test&order=latest"]'), "初始化失败时提供画廊入口");
  assert.ok(
    logged.mock.calls.some((call) => call.arguments.includes(failure)),
    "浏览器给出的原因写入控制台"
  );
  const route = () => document.querySelector("[data-route]")?.textContent;
  await React.act(async () => { await clock.advanceBy(4_999); });
  assert.equal(route(), "/embed/show?mode=waterfall&tag=test");
  await React.act(async () => { await clock.advanceBy(1); });
  assert.equal(route(), "/embed/gallery?tag=test&order=latest", "初始化失败五秒后进入画廊");
  await React.act(async () => render(7, false, "leave-early"));
  await React.act(async () => creations.at(-1)!.ready.reject(new WebGLUnavailableError()));
  assert.equal(clock.pendingCount(), 1);
  logged.mock.restore();
  calls.length = 0;
  await React.act(async () => root.unmount());
  unmounted = true;
  assert.equal(clock.pendingCount(), 0, "提前离开错误页取消自动跳转");
  await React.act(async () => {
    for (const { options } of creations) {
      options.onMotionActiveChange(true);
      options.onNeedImages(usage);
      options.onVisibleItems([]);
      options.onClusterFocusChange(null);
      options.onNeedClusterImages("theme:test", [images[0].id]);
    }
  });
  assert.equal(calls.length, 0, "已退休 Effect 不再发布运动或补图状态");
});

test("[Web/展映] Pixi waterfall 的按钮步长和密度边界严格限制为 0.5G 至 8G", () => {
  const desktop = showWaterfallDensity(1440);
  assert.deepEqual(desktop, {
    galleryColumns: 4,
    minimumColumns: 2,
    defaultColumns: 4,
    normalMaximumColumns: 6,
    warningColumns: 12,
    maximumColumns: 32
  });
  assert.equal(smallerShowWaterfallImages(4, desktop), 5);
  assert.equal(smallerShowWaterfallImages(31, desktop), 32);
  assert.equal(smallerShowWaterfallImages(32, desktop), 32);
  assert.equal(largerShowWaterfallImages(4, desktop), 3);
  assert.equal(largerShowWaterfallImages(2, desktop), 2);
  assert.equal(clampShowWaterfallColumns(-100, desktop), 2);
  assert.equal(clampShowWaterfallColumns(100, desktop), 32);

  const compact = showWaterfallDensity(1080);
  assert.equal(compact.galleryColumns, 3);
  assert.equal(compact.minimumColumns, 1.5);
  assert.equal(compact.normalMaximumColumns, 4.5);
  assert.equal(compact.warningColumns, 9);
  assert.equal(compact.maximumColumns, 24);
});
test("[Web/展映] waterfall 在窄屏与宽屏高密度视口执行各自 Sprite 驻留上限", async (t) => {
  for (const { width, maximum } of [
    { width: 760, maximum: 960 },
    { width: 761, maximum: 2_800 }
  ]) {
    await t.test(`${width}px`, (t) => {
      installPixiPaletteFixture(t);
      t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
      const target = createCameraTestElement(width, 5_000);
      const scene = new ShowPixiWaterfallScene({
        hasMore: false,
        width,
        height: 5_000,
        columns: showWaterfallDensity(width).maximumColumns,
        images: showImages(800),
        dataKey: `sprite-cap-${width}`,
        order: "latest",
        running: false,
        reducedMotion: false,
        speed: 28,
        inputElement: target.element,
        textureCache: {
          fitResidentLods: unchangedTextureLods,
          prefetchSources: () => undefined,
          acquire: () => ({ release() {} })
        } as unknown as ShowPixiTextureCache,
        renderer: {} as Renderer,
        onNeedImages() {},
        onOpen() {},
        onVisibleItems() {},
        onColumnsChange: (columns) => columns,
        onManualVerticalMovement() {}
      });
      t.after(() => {
        scene.destroy();
        assert.equal(target.listenerCount(), 0);
      });
      const stats = scene.stats();
      assert.equal(stats.activeSprites, maximum);
      assert.ok(stats.rejectedSprites > 0, "测试视口必须实际越过驻留上限");
    });
  }
});
test("[Web/展映] Pixi 纹理策略在窄屏与宽屏执行 12 / 16 个真实请求并发", async (t) => {
  for (const { width, maximumInFlight } of [
    { width: 760, maximumInFlight: 12 },
    { width: 761, maximumInFlight: 16 }
  ]) {
    await t.test(`${width}px`, async (t) => {
      const { ShowPixiTextureCache } =
        await import("../../../packages/web/src/pages/show/pixi/show-pixi-texture-cache.ts");
      let requests = 0;
      const requestSignals: AbortSignal[] = [];
      const restoreGlobals = installProperties(globalThis, {
        fetch: (_input: RequestInfo | URL, init?: RequestInit) => {
          requests += 1;
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error("纹理请求必须可取消"));
              return;
            }
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            requestSignals.push(signal);
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true
            });
          });
        }
      });
      let cache: InstanceType<typeof ShowPixiTextureCache> | undefined;
      const leases: Array<{ release: () => void }> = [];
      t.after(async () => {
        const errors: unknown[] = [];
        for (const lease of leases) {
          try {
            lease.release();
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          cache?.destroy();
        } catch (error) {
          errors.push(error);
        }
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.ok(
            requestSignals.every((signal) => signal.aborted),
            "销毁缓存必须取消全部活动纹理请求"
          );
        } catch (error) {
          errors.push(error);
        }
        try {
          restoreGlobals();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, "纹理并发用例资源未能全部清理");
        }
      });
      cache = new ShowPixiTextureCache(showPixiTextureCacheOptions(width, false));
      for (let index = 0; index < 32; index += 1) {
        leases.push(
          cache.acquire(
            `https://images.example/${index}.webp`,
            { pixelWidth: 128, pixelHeight: 128 },
            () => undefined
          )
        );
      }
      const textures = cache.stats();
      assert.equal(textures.inFlight, maximumInFlight);
      assert.equal(requests, maximumInFlight);
      assert.equal(textures.queued, 32 - maximumInFlight);
    });
  }
});
test("[Web/展映] Pixi float 只暴露有界图片尺寸档位", () => {
  assert.equal(showFloatSizeStepCount, 11);
  assert.equal(defaultShowFloatSizeIndex, 5);
  assert.equal(clampShowFloatSizeIndex(-100), 0);
  assert.equal(clampShowFloatSizeIndex(100), 10);
  assert.equal(clampShowFloatSizeIndex(2.6), 3);
});
test("[Web/展映] 移动端从展开选项切换三种画面与排序并保留独立 URL 选择", async (t) => {
  const h = await createConfigStreamHarness(t);
  const { React } = h;
  const { MemoryRouter, useLocation, useSearchParams } = await import("react-router");
  const { ShowMobileControls } =
    await import("../../../packages/web/src/pages/show/ShowControls.tsx");
  let search = "";
  function Browse() {
    const [params, setParams] = useSearchParams();
    search = useLocation().search;
    return React.createElement(ShowMobileControls, {
      onRunningChange() {},
      getSceneHref: (mode) => `?${updateImageBrowseSearchParams(params, { mode })}`,
      order: publicImageOrderFromSearchParams(params, "random"),
      onOrderChange: (order) => setParams(updateImageBrowseSearchParams(params, { order })),
      reducedMotion: false,
      running: true,
      scene: showModeFromSearchParams(params, "waterfall")
    });
  }
  await h.render(React.createElement(
    MemoryRouter,
    { initialEntries: ["/show?group=tag"] },
    React.createElement(Browse)
  ));
  const click = async (selector: string) => {
    const target = h.document.querySelector(selector);
    assert.ok(target, selector);
    await React.act(async () => dispatchDomEvent(h.window, target, "click", { button: 0 }));
  };
  for (const mode of ["cluster", "float", "waterfall"] as const) {
    await click('button[aria-label^="展映画面："]');
    assert.equal(h.document.querySelectorAll('.show-mobile-flyout-options a').length, 3);
    await click(`a[href*="mode=${mode}"]`);
    const params = new URLSearchParams(search);
    assert.equal(params.get("mode"), mode);
    assert.equal(params.get("group"), "tag");
    assert.equal(params.has("order"), false);
    assert.equal(h.document.querySelector('.show-mobile-flyout-options'), null);
  }
  await click('button[aria-label^="排列顺序："]');
  await click('button[aria-label="最旧优先"]');
  assert.equal(new URLSearchParams(search).get("order"), "oldest");
  assert.equal(new URLSearchParams(search).get("mode"), "waterfall");
  assert.equal(new URLSearchParams(search).get("group"), "tag");
  assert.equal(h.document.querySelector('.show-mobile-flyout-options'), null);
});
test("[Web/展映] Show Pixi 窄相机保持中心缩放、坐标换算与 resize 不漂移", () => {
  const target = createCameraTestElement();
  const camera = new ShowPixiCamera({
    element: target.element,
    width: 800,
    height: 600,
    initialScale: 1,
    minimumScale: 0.5,
    maximumScale: 2
  });
  camera.moveCorner(100, 50);
  assert.deepEqual(camera.getVisibleBounds(), {
    x: 100,
    y: 50,
    width: 800,
    height: 600
  });
  const center = camera.center;
  camera.setZoom(2);
  assert.ok(Math.abs(camera.center.x - center.x) < 0.0001);
  assert.ok(Math.abs(camera.center.y - center.y) < 0.0001);
  assert.deepEqual(camera.getVisibleBounds(), {
    x: 300,
    y: 200,
    width: 400,
    height: 300
  });
  camera.resize(1_000, 700);
  assert.ok(Math.abs(camera.center.x - center.x) < 0.0001);
  assert.ok(Math.abs(camera.center.y - center.y) < 0.0001);
  const world = { x: 420, y: 260 };
  const roundTrip = camera.screenToWorld(camera.worldToScreen(world));
  assert.ok(Math.abs(roundTrip.x - world.x) < 0.0001);
  assert.ok(Math.abs(roundTrip.y - world.y) < 0.0001);
  camera.destroy();
});
test("[Web/展映] Show Pixi 窄相机覆盖 drag、惯性、输入禁用与事件清理", () => {
  const target = createCameraTestElement();
  const movements: number[] = [];
  const camera = new ShowPixiCamera({
    element: target.element,
    width: 800,
    height: 600,
    initialScale: 1,
    minimumScale: 0.5,
    maximumScale: 2,
    onManualVerticalMovement: (delta) => movements.push(delta)
  });
  assert.equal(camera.listenerCount, 7);
  assert.equal(target.listenerCount(), 7);
  target.emit("pointerdown", {
    clientX: 100,
    clientY: 100,
    pointerId: 7,
    timeStamp: 10
  });
  target.emit("pointermove", {
    clientX: 180,
    clientY: 132,
    pointerId: 7,
    timeStamp: 26
  });
  assert.equal(camera.activePointers, 1);
  assert.equal(camera.left, -80);
  assert.equal(camera.top, -32);
  target.emit("pointerup", { pointerId: 7, timeStamp: 30 });
  const beforeInertia = camera.left;
  camera.update(16);
  assert.ok(camera.left < beforeInertia);
  assert.ok(movements.length >= 2);
  assert.ok(movements.every((delta) => delta < 0));
  camera.setInputEnabled(false);
  assert.equal(camera.activePointers, 0);
  assert.equal(camera.moving, false);
  const disabledLeft = camera.left;
  target.emit("pointerdown", { clientX: 10, clientY: 10, pointerId: 8 });
  target.emit("pointermove", { clientX: 80, clientY: 80, pointerId: 8 });
  assert.equal(camera.left, disabledLeft);
  camera.destroy();
  assert.equal(camera.listenerCount, 0);
  assert.equal(target.listenerCount(), 0);
});
test("[Web/展映] waterfall 导航位移保留拖动和惯性的指针类型，滚轮独立上报", async (t) => {
  for (const pointerType of ["mouse", "touch"]) {
    await t.test(pointerType, (t) => {
      const target = createCameraTestElement();
      const pointerTypes: Array<string | undefined> = [];
      const camera = new ShowPixiCamera({
        element: target.element,
        width: 800,
        height: 600,
        initialScale: 1,
        minimumScale: 0.5,
        maximumScale: 2,
        onManualVerticalMovement: (_delta, type) => pointerTypes.push(type)
      });
      t.after(() => camera.destroy());
      target.emit("pointerdown", { clientY: 100, timeStamp: 0, pointerType });
      target.emit("pointermove", { clientY: 180, timeStamp: 16, pointerType });
      assert.deepEqual(pointerTypes, [pointerType]);
      target.emit("pointerup", { timeStamp: 20, pointerType });
      camera.update(16);
      assert.deepEqual(pointerTypes, [pointerType, pointerType], "松手后的惯性沿用输入类型");
      pointerTypes.length = 0;
      target.emit("wheel", { deltaY: -120 });
      camera.update(16);
      assert.ok(pointerTypes.length > 0);
      assert.ok(
        pointerTypes.every((type) => type === undefined),
        "后续滚轮不继承鼠标拖动限制"
      );
    });
  }
});
test("[Web/展映] 相机在应用滚轮或双指缩放前取得允许的尺寸，程序化调整不再次请求", (t) => {
  const target = createCameraTestElement();
  const requests: Array<{ requested: number; before: number }> = [];
  const movements: number[] = [];
  const camera = new ShowPixiCamera({
    element: target.element,
    width: 800,
    height: 600,
    initialScale: 1,
    minimumScale: 0.1,
    maximumScale: 2,
    onManualVerticalMovement: (delta) => movements.push(delta),
    onZoomRequest: (requested) => {
      requests.push({ requested, before: camera.scale });
      return Math.max(0.5, requested);
    }
  });
  t.after(() => camera.destroy());
  target.emit("wheel", { ctrlKey: true, deltaY: 720, clientX: 400, clientY: 300 });
  assert.ok(requests[0].requested < 0.5);
  assert.equal(requests[0].before, 1);
  assert.equal(camera.scale, 0.5, "未应用请求中尚未允许的缩放");
  camera.setZoom(1);
  assert.equal(requests.length, 1);
  target.emit("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 200 });
  target.emit("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 300, clientY: 200 });
  target.emit("pointermove", {
    pointerId: 2,
    pointerType: "touch",
    clientX: 150,
    clientY: 200,
    timeStamp: 16
  });
  assert.equal(requests[1].requested, 0.25);
  assert.equal(requests[1].before, 1);
  assert.equal(camera.scale, 0.5);
  camera.setZoom(0.2);
  assert.equal(camera.scale, 0.2, "确认后的程序化调整不再请求");
  assert.equal(requests.length, 2);
  assert.deepEqual(movements, [], "提示和缩放不产生导航位移");
});
test("[Web/展映] waterfall 超过 3G 前停在边界，允许后继续缩放，窄屏和宽屏同源", async (t) => {
  for (const width of [760, 761, 1440]) {
    await t.test(`${width}px`, (t) => {
      const density = showWaterfallDensity(width);
      const target = createCameraTestElement(width, 600);
      const requests: number[] = [];
      let confirmed = false;
      const scene = new ShowPixiWaterfallScene({
        hasMore: false,
        width,
        height: 600,
        columns: density.warningColumns - 1,
        images: [],
        dataKey: "density-warning",
        order: "latest",
        running: false,
        reducedMotion: false,
        speed: 28,
        inputElement: target.element,
        textureCache: {
          fitResidentLods: unchangedTextureLods,
          prefetchSources: () => undefined
        } as unknown as ShowPixiTextureCache,
        renderer: {} as Renderer,
        onNeedImages: () => undefined,
        onOpen: () => undefined,
        onVisibleItems: () => undefined,
        onManualVerticalMovement: () => undefined,
        onColumnsChange: (columns) => {
          requests.push(columns);
          return confirmed ? columns : Math.min(columns, density.warningColumns);
        }
      });
      t.after(() => scene.destroy());
      target.emit("wheel", { ctrlKey: true, deltaY: 720, clientX: width / 2, clientY: 300 });
      assert.ok(requests[0] > density.warningColumns);
      assert.equal(scene.stats().waterfallColumns, density.warningColumns);
      const boundaryScale = scene.stats().waterfallScale!;
      for (let frame = 0; frame < 6; frame += 1) scene.update(48);
      assert.ok(Math.abs(scene.stats().waterfallScale! - boundaryScale) < 0.00001);
      confirmed = true;
      target.emit("wheel", { ctrlKey: true, deltaY: 120, clientX: width / 2, clientY: 300 });
      assert.ok(scene.stats().waterfallColumns! > density.warningColumns);
      assert.ok(scene.stats().waterfallScale! < boundaryScale, "确认后可以显示更多图片");
    });
  }
});
test("[Web/展映] Show Pixi 窄相机 wheel 与 pinch 按锚点缩放、夹取边界并结束租约", () => {
  const target = createCameraTestElement();
  const zoomEnds: number[] = [];
  const camera = new ShowPixiCamera({
    element: target.element,
    width: 800,
    height: 600,
    initialScale: 1,
    minimumScale: 0.5,
    maximumScale: 2,
    onZoomEnd: (scale) => zoomEnds.push(scale)
  });
  const wheelAnchor = { x: 300, y: 240 };
  const wheelWorld = camera.screenToWorld(wheelAnchor);
  assert.equal(
    target.emit("wheel", {
      ctrlKey: true,
      clientX: wheelAnchor.x,
      clientY: wheelAnchor.y,
      deltaY: -180
    }),
    true
  );
  assert.ok(camera.scale > 1 && camera.scale < 2);
  const wheelScreen = camera.worldToScreen(wheelWorld);
  assert.ok(Math.abs(wheelScreen.x - wheelAnchor.x) < 0.0001);
  assert.ok(Math.abs(wheelScreen.y - wheelAnchor.y) < 0.0001);
  camera.update(64);
  camera.update(64);
  camera.update(64);
  assert.equal(zoomEnds.length, 1);

  camera.setZoom(1);
  target.emit("pointerdown", {
    clientX: 200,
    clientY: 300,
    pointerId: 1,
    pointerType: "touch",
    timeStamp: 10
  });
  target.emit("pointerdown", {
    clientX: 600,
    clientY: 300,
    pointerId: 2,
    pointerType: "touch",
    timeStamp: 10
  });
  const pinchCenter = camera.center;
  target.emit("pointermove", {
    clientX: 100,
    clientY: 300,
    pointerId: 1,
    pointerType: "touch",
    timeStamp: 26
  });
  target.emit("pointermove", {
    clientX: 700,
    clientY: 300,
    pointerId: 2,
    pointerType: "touch",
    timeStamp: 26
  });
  assert.ok(Math.abs(camera.scale - 1.5) < 0.0001);
  assert.ok(Math.abs(camera.center.x - pinchCenter.x) < 0.0001);
  assert.ok(Math.abs(camera.center.y - pinchCenter.y) < 0.0001);
  target.emit("pointerup", { pointerId: 1, pointerType: "touch", timeStamp: 30 });
  target.emit("pointerup", { pointerId: 2, pointerType: "touch", timeStamp: 30 });
  assert.equal(zoomEnds.length, 2);
  camera.setZoom(100);
  assert.equal(camera.scale, 2);
  camera.setScaleLimits(0.75, 1.25);
  assert.equal(camera.scale, 1.25);
  camera.destroy();
});
test("[Web/展映] waterfall 只有手动纵向平移按屏幕像素上报导航，缩放、resize 和自动平移不触发", () => {
  const target = createCameraTestElement();
  const movements: number[] = [];
  const camera = new ShowPixiCamera({
    element: target.element,
    width: 800,
    height: 600,
    initialScale: 1,
    minimumScale: 0.5,
    maximumScale: 2,
    onManualVerticalMovement: (delta) => movements.push(delta)
  });
  try {
    camera.moveCorner(80, 140);
    camera.setZoom(1.5);
    camera.resize(1000, 700);
    target.emit("wheel", { ctrlKey: true, deltaY: -120, clientX: 300, clientY: 200 });
    for (let frame = 0; frame < 12; frame += 1) camera.update(16);
    assert.deepEqual(movements, []);

    const scale = camera.scale;
    const top = camera.top;
    target.emit("wheel", { deltaY: 180 });
    assert.equal(camera.top, top, "滚轮位移由 ticker 平滑消费");
    camera.update(16);
    assert.equal(camera.scale, scale);
    assert.ok(camera.top > top);
    assert.ok(movements.some((delta) => delta > 0));
    for (let frame = 0; frame < 120; frame += 1) camera.update(16);
    assert.equal(camera.moving, false, "余量结束即释放运动，不附加固定等待");
    const reported = movements.reduce((total, delta) => total + delta, 0);
    assert.ok(scale > 1 && Math.abs(reported - 180) < 0.05, "放大后仍按屏幕像素上报导航位移");

    movements.length = 0;
    target.emit("pointerdown", { clientX: 200, clientY: 200, pointerId: 1, pointerType: "touch" });
    target.emit("pointerdown", { clientX: 600, clientY: 200, pointerId: 2, pointerType: "touch" });
    target.emit("pointermove", {
      clientX: 700,
      clientY: 260,
      pointerId: 2,
      pointerType: "touch",
      timeStamp: 16
    });
    target.emit("pointerup", { pointerId: 1, pointerType: "touch", timeStamp: 20 });
    target.emit("pointerup", { pointerId: 2, pointerType: "touch", timeStamp: 20 });
    camera.update(16);
    assert.deepEqual(movements, [], "双指锚点修正不冒充手动纵移");
  } finally {
    camera.destroy();
  }
});
test("[Web/展映] 纹理缓存保留原图比例做居中裁剪，共享引用且释放全部解码资源", async (t) => {
  const { ShowPixiTextureCache } =
    await import("../../../packages/web/src/pages/show/pixi/show-pixi-texture-cache.ts");
  const calls: unknown[][] = [];
  const bitmaps: Array<{ width: number; height: number; closed: boolean; close: () => void }> = [];
  let requests = 0;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const replacements = {
    fetch: async () => {
      requests += 1;
      return new Response(new Blob(["image"]));
    },
    createImageBitmap: async (...args: unknown[]) => {
      calls.push(args);
      const options = args.at(-1) as { resizeWidth?: number; resizeHeight?: number };
      const bitmap = {
        width: options.resizeWidth ?? 200,
        height: options.resizeHeight ?? 800,
        closed: false,
        close() {
          this.closed = true;
        }
      };
      bitmaps.push(bitmap);
      return bitmap;
    }
  };
  for (const [key, value] of Object.entries(replacements)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const cache = new ShowPixiTextureCache({
    maximumEntries: 2,
    maximumPixels: 100_000,
    maximumInFlight: 2,
    maximumUnreferenced: 0,
    maximumSourceBytes: 10,
    generateMipmaps: false
  });
  t.after(() => {
    cache.destroy();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  let lease!: ReturnType<ShowPixiTextureCache["acquire"]>;
  const texture = await new Promise<Texture | null>((resolve) => {
    lease = cache.acquire(
      "https://images.example/tall.webp",
      {
        pixelWidth: 128,
        pixelHeight: 128,
        sourceRatio: 4
      },
      resolve
    );
  });
  assert.ok(texture);
  assert.equal(requests, 1);
  assert.equal(calls.length, 2, "极高原图必须先解码再裁剪，不能直接挤压到方形");
  assert.deepEqual(calls[1].slice(1, 5), [0, 300, 200, 200]);
  assert.equal(bitmaps[0].closed, true);
  let secondLease!: ReturnType<ShowPixiTextureCache["acquire"]>;
  const reused = await new Promise<Texture | null>((resolve) => {
    secondLease = cache.acquire(
      "https://images.example/tall.webp",
      {
        pixelWidth: 128,
        pixelHeight: 128,
        sourceRatio: 4
      },
      resolve
    );
  });
  assert.equal(reused, texture);
  assert.equal(requests, 1);
  lease.release();
  assert.equal(cache.stats().entries, 1, "另一个使用者仍持有引用时不销毁纹理");
  secondLease.release();
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().reservedPixels, 0);
  assert.ok(bitmaps.every((bitmap) => bitmap.closed));
  const acquireSize = (url: string, size: number) => {
    let held!: ReturnType<ShowPixiTextureCache["acquire"]>;
    const ready = new Promise<Texture | null>((resolve) => {
      held = cache.acquire(url, { pixelWidth: size, pixelHeight: size, sourceRatio: 1 }, resolve);
    });
    return { ready, release: () => held.release() };
  };
  const smaller = acquireSize("https://images.example/tall.webp", 32);
  assert.equal((await smaller.ready)?.width, 32);
  smaller.release();
  assert.equal(requests, 1, "纹理淘汰与换档仍复用同一图片字节");
  const concurrent = [32, 64].map((size) => acquireSize("https://images.example/other.webp", size));
  const decoded = await Promise.all(concurrent.map((item) => item.ready));
  assert.deepEqual(decoded.map((item) => item?.width), [32, 64]);
  assert.equal(requests, 2, "同地址不同档位的在途加载只下载一次");
  concurrent.forEach((item) => item.release());
  const third = acquireSize("https://images.example/third.webp", 32);
  await third.ready;
  third.release();
  assert.equal(cache.stats().sourceBytes, 10);
  const evicted = acquireSize("https://images.example/tall.webp", 32);
  await evicted.ready;
  evicted.release();
  assert.equal(requests, 4, "字节预算淘汰最久未使用图片，之后正常重新读取");
  const decodes = calls.length;
  cache.prefetchSources(["https://images.example/ahead.webp"]);
  await settle();
  assert.equal(requests, 5);
  assert.equal(calls.length, decodes, "字节预取只下载，不解码");
  const ahead = acquireSize("https://images.example/ahead.webp", 32);
  await ahead.ready;
  ahead.release();
  assert.equal(requests, 5, "卡片用预取的字节解码，不再下载");
  cache.prefetchSources(["https://images.example/later.webp"]);
  cache.destroy();
  await settle();
  assert.equal(cache.stats().sourceBytes, 0);
  assert.equal(cache.stats().sourceEntries, 0);
  assert.ok(bitmaps.every((bitmap) => bitmap.closed));
});
test("[Web/展映] 详情暂停导航保持原显隐状态，关闭后只在自动播放时重新计时", async (t) => {
  for (const movement of ["manual", "page"] as const) {
    await t.test(movement, async (t) => {
      const h = await createPublicNavigationHarness(t, { movement });
      await h.paused(true);
      await h.advance(6_000);
      assert.equal(h.visible(), true);
      await h.manual(600);
      assert.equal(h.visible(), true);
      await h.paused(false);
      await h.manual(600);
      assert.equal(h.visible(), false);
      await h.paused(true);
      await h.pointer(10);
      await h.manual(-600);
      await h.advance(6_000);
      assert.equal(h.visible(), false, "详情不唤出此前收起的导航");
      await h.paused(false);
      assert.equal(h.visible(), false);
      await h.pointer(100);
      await h.pointer(10);
      assert.equal(h.visible(), true);
      await h.advance(2_000);
      await h.paused(true);
      await h.advance(4_000);
      await h.paused(false);
      await h.advance(2_999);
      assert.equal(h.visible(), true);
      await h.advance(1);
      assert.equal(h.visible(), movement === "page");
    });
  }
});
test("[Web/展映] 展映图片只响应完整点击，来回拖动、取消与多指不打开详情", async (t) => {
  const h = await createTextureRecoveryHarness(t);
  let opened = 0;
  let openedIdentity: { id: string; key: string } | undefined;
  const card = h.card("pointer", (image, key) => {
    opened++;
    openedIdentity = { id: image.id, key };
  });
  await h.flush();
  const event = (x: number, pointerId = 1, isPrimary = true) =>
    pixiPointerEvent(x, 100, { pointerId, isPrimary, pointerType: "touch" });
  card.root.emit("pointerdown", event(100));
  card.root.emit("pointermove", event(300));
  card.root.emit("pointermove", event(100));
  card.root.emit("pointerup", event(100));
  assert.equal(opened, 0, "拖回起点仍是拖动");
  card.root.emit("pointerdown", event(100));
  card.clearPointerHover();
  card.root.emit("pointerup", event(100));
  assert.equal(opened, 0);
  card.root.emit("pointerdown", event(100));
  card.root.emit("pointerdown", event(101, 2, false));
  card.root.emit("pointerup", event(101, 2, false));
  card.root.emit("pointerup", event(100));
  assert.equal(opened, 0);
  card.root.emit("pointerdown", event(100));
  card.clearPointerHover();
  card.root.emit("pointerup", event(100));
  assert.equal(opened, 0, "场景取消跨卡片多指意图后不能打开详情");
  card.assign("second-copy", card.image!, 100, 100, 0.04);
  card.root.emit("pointerdown", event(100));
  card.root.emit("pointermove", event(103));
  card.root.emit("pointerup", event(102));
  assert.equal(opened, 1, "保留正常点击的小幅抖动容差");
  assert.deepEqual(
    openedIdentity,
    { id: "pointer", key: "second-copy" },
    "详情查询和返回焦点分别使用图片 ID 与当前槽位"
  );
});
test("[Web/展映] 展映卡片身份更换清理旧焦点，调整尺寸仍保留当前焦点", async (t) => {
  const h = await createTextureRecoveryHarness(t);
  const card = h.card("focus");
  await h.flush();
  const image = card.image!;
  card.setFocused(true);
  card.assign(card.key, image, 110, 110, 0.04, true);
  assert.equal(card.isInteractionActive, true, "同一图片缩放不丢失键盘焦点");
  card.assign("replacement", { ...image, id: "replacement" }, 110, 110, 0.04);
  assert.equal(card.isInteractionActive, false, "复用卡片不能把旧焦点转给新图");
  assert.equal(card.root.zIndex, 1);
});
test("[Web/展映] 悬浮卡片缩放时快照、边框与透视命中边界保持对齐", async (t) => {
  installPixiPaletteFixture(t);
  const { ShowPixiCard, ShowPixiPerspectiveCoordinator } =
    await import("../../../packages/web/src/pages/show/pixi/show-pixi-card.ts");
  const { Polygon, RenderTexture, PerspectiveMesh, MeshSimple } = await import("pixi.js");
  class TestCanvas {
    width = 128;
    height = 1;
    getContext() {
      return {
        createImageData: (width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4)
        }),
        putImageData() {}
      };
    }
  }
  const globals = {
    HTMLCanvasElement: TestCanvas,
    document: { documentElement: {}, createElement: () => new TestCanvas() },
    window: { devicePixelRatio: 1 },
    devicePixelRatio: 1
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let snapshotCount = 0;
  const snapshots: InstanceType<typeof RenderTexture>[] = [];
  let snapshot!: { frame: Rectangle; photo: number[]; texture: InstanceType<typeof RenderTexture> };
  let renderScale = 1;
  let card!: InstanceType<typeof ShowPixiCard>;
  const photoRect = (width: number, height: number) => {
    const borderWidth = Math.min(width / 2, height / 2, 1 / renderScale);
    const innerWidth = Math.max(0, width - borderWidth * 2);
    const innerHeight = Math.max(0, height - borderWidth * 2);
    return [-innerWidth / 2, -innerHeight / 2, innerWidth, innerHeight];
  };
  const renderer = {
    generateTexture({ frame }: { frame: Rectangle }) {
      snapshotCount += 1;
      const texture = RenderTexture.create({
        width: Math.floor(frame.width),
        height: Math.floor(frame.height)
      });
      snapshots.push(texture);
      snapshot = {
        frame: frame.clone(),
        photo: photoRect(card.width, card.height),
        texture
      };
      return texture;
    }
  } as unknown as Renderer;
  const cache = {
    acquire: () => ({ release() {} })
  } as unknown as import("../../../packages/web/src/pages/show/pixi/show-pixi-texture-cache.ts").ShowPixiTextureCache;
  card = new ShowPixiCard(cache, () => {}, renderer, new ShowPixiPerspectiveCoordinator());
  t.after(() => {
    card.destroy();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  const image = { ...showImages(1)[0], width: 400, height: 600 };
  card.assign("zoom", image, 240.35, 360.525, 0);
  card.setVisible(true);
  const restingHitArea = card.root.hitArea;
  card.root.emit("pointerover", pixiPointerEvent(80, -100));
  card.setFocused(true);
  // Map a snapshot pixel through the actual four mesh corners, independently
  // of the card's projection code, then compare with the edge mesh's inner rim.
  const projectSnapshot = (x: number, y: number, corners: number[]) => {
    const u = (x - snapshot.frame.x) / snapshot.texture.width;
    const v = (y - snapshot.frame.y) / snapshot.texture.height;
    const [x0, y0, x1, y1, x2, y2, x3, y3] = corners;
    const dx1 = x1 - x2,
      dx2 = x3 - x2,
      dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2,
      dy2 = y3 - y2,
      dy3 = y0 - y1 + y2 - y3;
    const denominator = dx1 * dy2 - dx2 * dy1;
    const g = (dx3 * dy2 - dx2 * dy3) / denominator;
    const h = (dx1 * dy3 - dx3 * dy1) / denominator;
    const divisor = g * u + h * v + 1;
    return [
      ((x1 - x0 + g * x1) * u + (x3 - x0 + h * x3) * v + x0) / divisor,
      ((y1 - y0 + g * y1) * u + (y3 - y0 + h * y3) * v + y0) / divisor
    ];
  };
  const assertAligned = () => {
    const photoMesh = card.visual.children.find(
      (child) => child instanceof PerspectiveMesh
    )! as InstanceType<typeof PerspectiveMesh>;
    const edge = card.visual.children.find((child) => child instanceof MeshSimple)! as InstanceType<
      typeof MeshSimple
    >;
    assert.ok(photoMesh);
    assert.ok(edge);
    const [x, y, width, height] = snapshot.photo;
    const edgePositions = edge.geometry.getBuffer("aPosition").data;
    // Each side midpoint is an actual vertex: 6 arc samples + 8 straight samples.
    for (const [side, sx, sy] of [
      [0, 0, y + height],
      [1, x, 0],
      [2, 0, y],
      [3, x + width, 0]
    ]) {
      const projected = projectSnapshot(sx, sy, photoMesh.geometry.corners);
      const offset = (side * 22 + 14) * 4 + 2;
      const error = Math.hypot(
        projected[0] - edgePositions[offset],
        projected[1] - edgePositions[offset + 1]
      );
      assert.ok(error < 0.002, `图片与边框偏移 ${error.toFixed(4)}px`);
    }
  };
  for (let frame = 0; frame < 12; frame += 1) {
    card.update(16);
    assertAligned();
  }
  const perspectiveHitArea = card.root.hitArea;
  assert.ok(perspectiveHitArea instanceof Polygon);
  assert.equal(perspectiveHitArea.points.length, 8);
  assert.ok(perspectiveHitArea.contains(0, 0));
  const insetCorners = [
    [-card.width * 0.49, -card.height * 0.49],
    [card.width * 0.49, -card.height * 0.49],
    [card.width * 0.49, card.height * 0.49],
    [-card.width * 0.49, card.height * 0.49]
  ];
  assert.ok(
    insetCorners.some(([x, y]) => !perspectiveHitArea.contains(x!, y!)),
    "倾斜后旧矩形角落不能继续成为透明命中区"
  );
  const initialCount = snapshotCount;
  for (const scale of [1.02, 1.05, 1.08, 1.03, 0.99, 1]) {
    renderScale = scale;
    card.setRenderScale(scale);
    card.update(16);
    assertAligned();
    assert.equal(card.root.hitArea, perspectiveHitArea, "透视帧复用同一命中多边形");
  }
  assert.equal(snapshotCount, initialCount, "同档连续缩放不逐帧重新截图");
  const initialSnapshotWidth = snapshot.frame.width;
  card.assign("zoom", image, 400.75, 601.125, 0, true);
  for (let frame = 0; frame < 50; frame += 1) {
    card.update(16, true);
    assertAligned();
  }
  assert.ok(snapshotCount > initialCount, "卡片变大后更新快照，保持悬浮清晰度");
  assert.ok(snapshotCount - initialCount < 10, "平滑尺寸变化按档位更新快照，不逐帧创建纹理");
  assert.ok(snapshot.frame.width > initialSnapshotWidth * 1.4);
  assert.ok(snapshots.slice(0, -1).every((texture) => texture.destroyed), "尺寸变化释放旧快照");
  const resizedCount = snapshotCount;
  renderScale = 1.3;
  card.setRenderScale(1.3);
  card.update(16);
  assertAligned();
  assert.equal(snapshotCount, resizedCount + 1, "跨分辨率档位仅重建一次快照");
  card.clearPointerHover();
  assert.equal(card.root.hitArea, restingHitArea, "离开透视后恢复稳定矩形命中区");
  assert.equal(card.visual.children.length, 1, "离开悬浮释放快照和边框网格");
  assert.equal(snapshot.texture.destroyed, true);
});
test("[Web/展映] float 单图循环填屏时键盘只固定当前卡片，其余副本继续运动", (t) => {
  const h = createFloatSceneHarness(t, { count: 1 });
  h.scene.setMotion(true, false);
  h.scene.focusCard(h.visibleItems()[0].key);
  const focused = h.scene.root.children.filter((card) => card.zIndex === 100_000);
  assert.equal(focused.length, 1);
  const before = new Map(h.scene.root.children.map((card) => [card, card.y]));
  h.advance(30);
  assert.equal(focused[0].y, before.get(focused[0]));
  assert.ok(
    h.scene.root.children.some((card) => card !== focused[0] && card.y !== before.get(card))
  );
  h.scene.focusCard(null);
  h.advance(2);
  assert.ok(focused[0].y < before.get(focused[0])!);
});
test("[Web/展映] waterfall 单图循环填屏时焦点只属于当前卡片槽位", (t) => {
  installPixiPaletteFixture(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, "devicePixelRatio");
  Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1 });
  let visible: readonly ShowPixiVisibleItem[] = [];
  const target = createCameraTestElement(1440, 900);
  const scene = new ShowPixiWaterfallScene({
    hasMore: false,
    width: 1440,
    height: 900,
    columns: 4,
    images: showImages(1),
    dataKey: "single-image",
    order: "latest",
    running: false,
    reducedMotion: false,
    speed: 28,
    inputElement: target.element,
    textureCache: {
      fitResidentLods: unchangedTextureLods,
      prefetchSources: () => undefined,
      acquire: () => ({ release() {} })
    } as unknown as ShowPixiTextureCache,
    renderer: {} as Renderer,
    onNeedImages() {},
    onOpen() {},
    onManualVerticalMovement() {},
    onVisibleItems: (items) => {
      visible = items;
    },
    onColumnsChange: (columns) => columns
  });
  t.after(() => {
    scene.destroy();
    if (original) Object.defineProperty(globalThis, "devicePixelRatio", original);
    else delete (globalThis as Record<string, unknown>).devicePixelRatio;
  });
  assert.ok(visible.length > 1);
  assert.equal(new Set(visible.map((item) => item.image.id)).size, 1);
  const focused = () => scene.root.children.filter((card) => card.zIndex === 100_000);
  scene.focusCard(visible[0].key);
  assert.equal(focused().length, 1);
  const first = focused()[0];
  scene.focusCard(visible[1].key);
  assert.equal(focused().length, 1);
  assert.notEqual(focused()[0], first);
  scene.focusCard(null);
  assert.equal(focused().length, 0);
});
test("[Web/展映] 瀑布稳定暂停后仍响应数据、尺寸、手动移动和恢复播放", (t) => {
  installPixiPaletteFixture(t);
  let now = 1000;
  t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
  t.after(installProperties(performance, { now: () => now }));
  const target = createCameraTestElement(1440, 900);
  let visible: readonly ShowPixiVisibleItem[] = [];
  const images = showImages(80);
  const scene = new ShowPixiWaterfallScene({
    width: 1440,
    height: 900,
    columns: 4,
    images,
    dataKey: "paused",
    order: "latest",
    hasMore: false,
    running: false,
    reducedMotion: false,
    speed: 28,
    inputElement: target.element,
    textureCache: {
      fitResidentLods: unchangedTextureLods,
      prefetchSources: () => undefined,
      acquire: () => ({ release() {} })
    } as unknown as ShowPixiTextureCache,
    renderer: {} as Renderer,
    onNeedImages() {},
    onOpen() {},
    onManualVerticalMovement() {},
    onVisibleItems: (items) => {
      visible = items;
    },
    onColumnsChange: (columns) => columns
  });
  t.after(() => scene.destroy());
  const advance = () => {
    for (let i = 0; i < 120; i++) {
      now += 16;
      scene.update(16);
    }
  };
  const before = scene.stats();
  advance();
  assert.equal(scene.stats().waterfallCameraY, before.waterfallCameraY);
  assert.equal(scene.stats().layoutRevision, before.layoutRevision);
  const id = visible[0]!.image.id;
  scene.setImages(
    images.map((image) => (image.id === id ? { ...image, title: "updated while paused" } : image)),
    "paused",
    "latest",
    false
  );
  assert.equal(visible.find((item) => item.image.id === id)?.image.title, "updated while paused");
  scene.resize(760, 600);
  assert.ok(visible.length > 0);
  const top = scene.stats().waterfallCameraY!;
  target.emit("wheel", { deltaY: 1000 });
  advance();
  assert.ok(scene.stats().waterfallCameraY! > top);
  const moved = scene.stats().waterfallCameraY!;
  scene.setMotion(true, false);
  advance();
  assert.ok(scene.stats().waterfallCameraY! > moved);
  assert.ok(visible.length > 0);
});

test("[Web/展映] 展映诊断按需采集，运动回调和销毁不依赖诊断开关", async (t) => {
  for (const enabled of [false, true]) {
    await t.test(enabled ? "开启诊断" : "生产默认关闭", (t) => {
      const { document } = parseHTML("<html><body></body></html>");
      const motion: boolean[] = [];
      let observed = 0;
      let disconnected = 0;
      let resizeDisconnected = 0;
      let tick = (_ticker: { elapsedMS: number }) => {};
      const globals = {
        document,
        devicePixelRatio: 1,
        window: Object.assign(new EventTarget(), {
          innerWidth: 1440,
          innerHeight: 900,
          matchMedia: () => Object.assign(new EventTarget(), { matches: false })
        }),
        ResizeObserver: class {
          observe() {}
          disconnect() {
            resizeDisconnected++;
          }
        },
        PerformanceObserver: class {
          static supportedEntryTypes = ["longtask"];
          observe() {
            observed++;
          }
          disconnect() {
            disconnected++;
          }
        }
      };
      const originals = new Map(
        Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
      );
      for (const [key, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      }
      let runtime: ShowPixiRuntime | undefined;
      t.after(() => {
        runtime?.destroy();
        for (const [key, descriptor] of originals) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else delete (globalThis as Record<string, unknown>)[key];
        }
      });
      const host = document.createElement("div");
      Object.defineProperties(host, {
        clientWidth: { configurable: true, value: 1440 },
        clientHeight: { configurable: true, value: 900 }
      });
      document.body.appendChild(host);
      const output = enabled ? document.createElement("output") : null;
      const app = {
        canvas: document.createElement("canvas"),
        stage: new Container(),
        renderer: { resize() {}, events: { setCursor() {} } },
        ticker: {
          count: 0,
          started: true,
          add(callback: typeof tick) {
            tick = callback;
            this.count++;
          },
          remove(callback: typeof tick) {
            assert.equal(callback, tick);
            this.count--;
          }
        },
        start() {
          this.ticker.started = true;
        },
        stop() {
          this.ticker.started = false;
        },
        destroy() {
          this.canvas.remove();
          this.stage.destroy({ children: true });
        }
      };
      // Inject the GPU shell; exercise the actual runtime and scenes, without
      // creating another initialization or diagnostic implementation for tests.
      runtime = Reflect.construct(ShowPixiRuntime, [
        host,
        app,
        {
          scene: "float",
          images: [],
          dataKey: "diagnostics",
          order: "latest",
          waterfallColumns: 4,
          floatSizeIndex: 5,
          running: true,
          speed: 28,
          statsElement: output,
          onColumnsChange: (value: number) => value,
          onFloatSizeIndexChange: (value: number) => value,
          onMotionActiveChange: (active: boolean) => motion.push(active),
          onManualVerticalMovement() {},
          onNeedImages() {},
          onOpen() {},
          onVisibleItems() {}
        }
      ]) as ShowPixiRuntime;
      for (let i = 0; i < 10; i++) tick({ elapsedMS: 16 });
      assert.equal(runtime.snapshot().frames, enabled ? 10 : 0);
      assert.equal(observed, enabled ? 1 : 0);
      assert.deepEqual(motion, [true]);
      runtime.setRunning(false);
      runtime.setRunning(true);
      runtime.setDialogOpen(true);
      runtime.setDialogOpen(false);
      runtime.setScene("waterfall");
      assert.deepEqual(motion, [true, false, true, false, true]);
      assert.equal(runtime.snapshot().inputEnabled, true);
      if (enabled) {
        runtime.exposeDebug();
        assert.equal(output!.dataset.scene, "waterfall");
        assert.equal(window.__imageShowPixiDebug?.snapshot().frames, 10);
      } else {
        assert.equal(window.__imageShowPixiDebug, undefined);
      }
      runtime.destroy();
      assert.equal(motion.at(-1), false);
      assert.equal(disconnected, enabled ? 1 : 0);
      assert.equal(resizeDisconnected, 1);
      assert.equal(app.ticker.count, 0);
      assert.equal(app.ticker.started, false);
      assert.equal(app.canvas.isConnected, false);
      assert.equal(window.__imageShowPixiDebug, undefined);
      if (enabled)
        assert.deepEqual(window.__imageShowPixiLastCleanup, {
          activePointers: 0,
          canvasConnected: false,
          inputListenerCount: 0,
          runtimeTickerRemoved: true,
          sceneActive: false,
          textureEntries: 0,
          tickerStarted: false
        });
    });
  }
});
test("[Web/展映] 展映稳定几何复用命中矩形，缩放和聚焦变化仍更新几何", async (t) => {
  const h = await createTextureRecoveryHarness(t);
  const card = h.card("stable-geometry");
  await h.flush();
  const bounds = card.root.hitArea as Rectangle;
  card.update(16);
  assert.equal(card.root.hitArea, bounds);
  assert.deepEqual([bounds.x, bounds.y, bounds.width, bounds.height], [-50, -50, 100, 100]);
  card.assign(card.key, card.image!, 180, 260, 0.04, true);
  card.setFocused(true);
  for (let i = 0; i < 150; i++) card.update(16, true);
  assert.equal(card.root.hitArea, bounds);
  assert.deepEqual([bounds.x, bounds.y, bounds.width, bounds.height], [-90, -130, 180, 260]);
  assert.equal(card.root.zIndex, 100_000);
  assert.ok(card.root.scale.x > 1);
  card.setRenderScale(0.5);
  card.update(16);
  assert.equal(card.root.hitArea, bounds);
  assert.equal(card.isInteractionActive, true);
});
test("[Web/展映] float 键盘聚焦卡片离开驻留带后不向新图片传递焦点", (t) => {
  const h = createFloatSceneHarness(t);
  const key = h.visibleItems()[0]!.key;
  h.scene.focusCard(key);
  assert.ok(h.scene.root.children.some((card) => card.zIndex === 100_000));
  h.dragBy(-2_000);
  assert.ok(h.scene.stats().recycledSprites > 0);
  assert.ok(
    h.scene.root.children.every((card) => card.zIndex !== 100_000),
    "离开驻留带的卡片不把焦点带给新进入的图片"
  );
  h.target.emit("pointerup", { timeStamp: 32 });
  h.advance(180);
  assert.ok(h.visibleItems().every((item) => item.key !== key), "聚焦卡片随拖动离开驻留带");
  const card = floatCardPositions(h.scene).find((item) => item.y > 200 && item.y < 700)!.root;
  const settledY = card.y;
  h.scene.setMotion(true, false);
  h.advance(2);
  assert.ok(card.y < settledY, "释放手动输入后新图片继续自动上浮");
});
test("[Web/展映] 高密度瀑布在像素预算内原位补齐全部驻留卡片", async (t) => {
  for (const width of [760, 1440]) {
    for (const densityOffset of [0, 4])
      await t.test(`${width}px / 最大列数减 ${densityOffset}`, async (t) => {
        const policy = showPixiTextureCacheOptions(width, true);
        const h = await createTextureRecoveryHarness(t, policy);
        t.after(installProperties(globalThis, { devicePixelRatio: 3 }));
        const height = 1800;
        const target = createCameraTestElement(width, height);
        const scene = new ShowPixiWaterfallScene({
          width,
          height,
          columns: showWaterfallDensity(width).maximumColumns - densityOffset,
          images: showImages(800),
          dataKey: "resident-budget",
          order: "latest",
          hasMore: false,
          running: false,
          reducedMotion: false,
          speed: 28,
          inputElement: target.element,
          textureCache: h.cache,
          renderer: {} as Renderer,
          onNeedImages() {},
          onOpen() {},
          onVisibleItems() {},
          onManualVerticalMovement() {},
          onColumnsChange: (columns) => columns
        });
        t.after(() => scene.destroy());
        const before = scene.stats();
        assert.ok(before.activeSprites > 300, "必须覆盖真实高密度驻留集合");
        await h.flush();
        const loaded = scene.stats();
        assert.equal(
          loaded.textureReadySprites,
          loaded.activeSprites,
          "无需缩放、重排或下一次 tick 才补齐"
        );
        assert.equal(loaded.layoutRevision, before.layoutRevision);
        assert.equal(loaded.waterfallScale, before.waterfallScale);
        assert.equal(h.cache.stats().rejected, 0, "完整驻留集合本身必须可被预算容纳");
        assert.ok(h.cache.stats().reservedPixels <= policy.maximumPixels);
        const requests = h.requests.length;
        scene.setImages(showImages(800), "resident-budget", "latest", false);
        await h.flush();
        assert.equal(h.requests.length, requests, "同一集合保持已解码纹理复用");
        scene.destroy();
        await h.flush();
        assert.equal(h.cache.stats().referenced, 0);
      });
  }
});

test("[Web/展映] 驻留预算共享同图副本，集合缩小后恢复目标解码尺寸", async (t) => {
  const h = await createTextureRecoveryHarness(t, { maximumEntries: 20, maximumPixels: 100_000 });
  const requested = { pixelWidth: 256, pixelHeight: 256, sourceRatio: 1 };
  const copies = Array.from({ length: 800 }, (_, index) => ({
    url:
      index % 2
        ? "https://TEXTURES.example:443/shared.webp"
        : "https://textures.example/shared.webp",
    lod: requested
  }));
  assert.ok(h.cache.fitResidentLods(copies).every((lod) => lod.pixelWidth === 256));
  const crowded = h.cache.fitResidentLods(
    Array.from({ length: 8 }, (_, index) => ({
      url: `https://textures.example/${index}.webp`,
      lod: requested
    }))
  );
  assert.ok(crowded.every((lod) => lod.pixelWidth < 256 && lod.pixelWidth === lod.pixelHeight));
  assert.deepEqual(
    h.cache.fitResidentLods(copies),
    copies.map(() => requested)
  );
  assert.equal(h.requests.length, 0, "选择解码尺寸本身不发请求或占用纹理");
});

test("[Web/展映] 下载挂起时纹理等待节点有界，恢复后只加载仍有效的任务", async (t) => {
  const h = await createTextureRecoveryHarness(t, {
    maximumEntries: 4,
    maximumInFlight: 2,
    maximumUnreferenced: 2
  });
  const releaseFirst = h.hold("held-first");
  const releaseSecond = h.hold("held-second");
  const lod = { pixelWidth: 16, pixelHeight: 16 };
  const url = (id: string) => `https://textures.example/small/${id.slice(-2)}/${id}.webp`;
  const acquire = (id: string) =>
    h.cache.acquire(url(id), lod, () => {});
  const first = acquire("held-first");
  const second = acquire("held-second");
  for (let index = 0; index < 10_000; index += 1) {
    acquire(`recycled-${index % 800}`).release();
  }
  assert.equal(h.cache.stats().entries, 4);
  assert.equal(h.cache.stats().inFlight, 2);
  assert.ok(h.cache.stats().queued <= 2, "实际等待节点随淘汰同步释放");
  const valid = acquire("still-needed");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.cache.stats().inFlight, 2, "释放前两次下载跨异步调度仍挂起");
  assert.deepEqual(h.requests, [url("held-first"), url("held-second")]);
  releaseFirst();
  releaseSecond();
  await h.flush();
  assert.deepEqual(
    h.requests,
    ["held-first", "held-second", "still-needed"].map(url)
  );
  first.release();
  second.release();
  valid.release();
  h.cache.destroy();
  assert.equal(h.cache.stats().queued, 0);
  assert.equal(h.cache.stats().entries, 0);
});

test("[Web/展映] 同步释放与拒绝交错时补发错过的容量变化，容量不变时不空转", async (t) => {
  const h = await createTextureRecoveryHarness(t, {
    maximumEntries: 3,
    maximumPixels: 1_000,
    maximumUnreferenced: 2
  });
  const { ShowPixiCard, ShowPixiPerspectiveCoordinator } =
    await import("../../../packages/web/src/pages/show/pixi/show-pixi-card.ts");
  const first = h.cache.acquire(
    "https://textures.example/a.webp",
    { pixelWidth: 20, pixelHeight: 20 },
    () => {}
  );
  const second = h.cache.acquire(
    "https://textures.example/b.webp",
    { pixelWidth: 20, pixelHeight: 20 },
    () => {}
  );
  await h.flush();
  const card = new ShowPixiCard(
    h.cache,
    () => {},
    {} as Renderer,
    new ShowPixiPerspectiveCoordinator()
  );
  t.after(() => card.destroy());
  first.release();
  card.assign(
    "c",
    {...showImages(1)[0],base_url:"/images"},
    100,
    200,
    0.04,
    false,
    100,
    1,
    { pixelWidth: 20, pixelHeight: 40 }
  );
  card.root.position.set(143, 257);
  second.release();
  await h.flush();
  assert.equal(card.isTextureReady, true, "通知先于等待注册时也应补图，不依赖缩放或其他释放");
  assert.deepEqual([card.root.x, card.root.y, card.root.rotation], [143, 257, 0.04]);
  assert.equal(h.requests.length, 3);
  const waiting = h.card("still-full");
  await h.flush();
  const rejected = h.cache.stats().rejected;
  await h.flush();
  assert.equal(waiting.isTextureReady, false);
  assert.equal(h.cache.stats().rejected, rejected, "没有新的可用性变化就不重新申请");
  assert.equal(h.requests.length, 3);
});

for (const phase of ["headers", "body"] as const) {
  test(`[Web/展映] 挂起纹理读取超时释放槽位，退避到期自动恢复且销毁不记故障 / ${phase}`, async (t) => {
    const clock = installControlledClock(t, window, {
      includeGlobalTimers: true,
      includeDateNow: false
    });
    const h = await createTextureRecoveryHarness(t, { maximumEntries: 4, maximumInFlight: 2 });
    const healthyFetch = globalThis.fetch;
    const signals: AbortSignal[] = [];
    let recovered = false;
    let reads = 0;
    t.after(
      installProperties(globalThis, {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          reads++;
          if (!String(input).includes("hung") || recovered) return healthyFetch(input, init);
          const signal = init?.signal;
          assert.ok(signal);
          signals.push(signal);
          if (phase === "headers")
            return new Promise<Response>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true
              });
            });
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2]));
                  signal.addEventListener("abort", () => controller.error(signal.reason), {
                    once: true
                  });
                }
              })
            )
          );
        }
      })
    );
    const first = h.card("hung-first");
    const second = h.card("hung-second");
    first.destroy();
    second.destroy();
    const healthy = h.card("healthy");
    await clock.advanceBy(29_999);
    assert.equal(reads, 2);
    assert.equal(h.cache.stats().inFlight, 2);
    await clock.advanceBy(1);
    await h.flush();
    assert.equal(healthy.isTextureReady, true);
    assert.equal(reads, 3);
    assert.ok(signals.every((signal) => signal.aborted && signal.reason.name === "TimeoutError"));
    assert.equal(h.cache.stats().failures, 2);
    recovered = true;
    const retry = h.card("hung-first");
    await clock.advanceBy(1_999);
    assert.equal(reads, 3, "退避期间等待的卡片不重新下载");
    await clock.advanceBy(1);
    await h.flush();
    assert.equal(retry.isTextureReady, true, "读取超时归入可恢复传输失败");
    assert.equal(reads, 4, "已销毁的第二张卡片不再请求");
    assert.equal(clock.pendingCount(), 0, "恢复后没有遗留计时器");
    recovered = false;
    h.card("hung-destroy");
    h.cache.destroy();
    await h.flush();
    assert.equal(signals.at(-1)?.reason.name, "AbortError");
    assert.equal(h.cache.stats().failures, 2, "生命周期取消不记录为图片故障");
    assert.equal(h.cache.stats().inFlight, 0);
    assert.equal(clock.pendingCount(), 0, "销毁清理读取期限");
  });
}

test("[Web/展映] 纹理容量释放唤醒等待卡片且不重置位置，销毁卡片取消等待", async (t) => {
  const h = await createTextureRecoveryHarness(t);
  const first = h.card("first");
  await h.flush();
  assert.equal(first.isTextureReady, true);
  const waiting = h.card("waiting");
  waiting.root.position.set(143, 257);
  waiting.root.rotation = 0.08;
  await h.flush();
  assert.equal(waiting.isTextureReady, false);
  assert.equal(h.requests.length, 1, "容量不足不发请求");
  first.destroy();
  await h.flush();
  assert.equal(waiting.isTextureReady, true, "不依赖重新 assign 或 ticker 才恢复");
  assert.deepEqual([waiting.root.x, waiting.root.y, waiting.root.rotation], [143, 257, 0.08]);
  const removed = h.card("removed");
  await h.flush();
  removed.destroy();
  waiting.destroy();
  await h.flush();
  assert.equal(h.requests.length, 2, "已回收卡片不能被缓存唤醒");
  assert.equal(h.cache.stats().entries, 0);
  assert.equal(h.cache.stats().reservedPixels, 0);
});
test("[Web/展映] 加载中释放的纹理在完成后唤醒等待卡片，即使空闲 LRU 未超限", async (t) => {
  const h = await createTextureRecoveryHarness(t, {
    maximumUnreferenced: 1,
    maximumPixels: 100_000
  });
  const finish = h.hold("held");
  const first = h.card("held");
  const waiting = h.card("waiting");
  await new Promise((resolve) => setImmediate(resolve));
  first.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.isTextureReady, false);
  assert.equal(h.requests.length, 1);
  assert.ok(h.cache.stats().rejected >= 2, "loading 时释放引用仍不能淘汰该纹理");
  finish();
  await h.flush();
  assert.equal(waiting.isTextureReady, true, "ready 后可淘汰的状态转换必须唤醒等待者");
  assert.equal(h.requests.length, 2);
});
test("[Web/展映] 纹理传输失败有界暂停，恢复联网允许重试且不重试 HTTP 错误", async (t) => {
  for (const phase of ["headers", "body"] as const) {
    await t.test(phase, async (t) => {
      const h = await createTextureRecoveryHarness(t, { maximumEntries: 6 });
      const missing = h.card("missing");
      await h.flush();
      h.setOffline(true, phase);
      const cards = [];
      for (let i = 0; i < 4; i += 1) {
        cards.push(h.card(`offline-${i}`));
        await h.flush();
      }
      assert.equal(h.requests.length, 4, "同源三次传输失败后停止该来源请求");
      await h.flush();
      assert.equal(h.requests.length, 4, "等待期间不轮询网络");
      const resumedCard = h.card("offline-0");
      h.setOffline(false);
      h.cache.resumeTransportRequests();
      await h.flush();
      assert.equal(
        resumedCard.isTextureReady,
        true,
        "同一提交内创建卡片并恢复播放不能丢掉待恢复租约"
      );
      assert.ok(
        cards.every((card) => card.isTextureReady),
        JSON.stringify({
          ready: cards.map((card) => card.isTextureReady),
          requests: h.requests,
          stats: h.cache.stats()
        })
      );
      assert.equal(missing.isTextureReady, false);
      assert.equal(h.requests.filter((url) => url.includes("missing")).length, 1);
      assert.equal(h.requests.length, 8);
    });
  }
});
test("[Web/展映] 详情成功加载同一 URL 后恢复失败纹理，原位共享且不重试其他失败图", async (t) => {
  for (const failure of ["headers", "body", "http", "decode"] as const) {
    await t.test(failure, async (t) => {
      const h = await createTextureRecoveryHarness(t, { maximumEntries: 6 });
      const healthy = h.card("healthy");
      await h.flush();
      const other = h.card("missing-other");
      await h.flush();
      if (failure === "http") h.setStatus("recover", 503);
      else if (failure === "decode") h.setDecodeFailure(true);
      else h.setOffline(true, failure);
      const first = h.card("recover");
      await h.flush();
      const second = h.card("recover");
      first.root.position.set(143, 257);
      first.root.rotation = 0.08;
      await h.flush();
      assert.equal(first.isTextureReady, false);
      assert.equal(h.requests.length, 3);
      h.setOffline(false);
      h.setDecodeFailure(false);
      h.setStatus("recover", 200);
      h.cache.retryFailedUrl("https://textures.example/full-recover.webp");
      await h.flush();
      assert.equal(h.requests.length, 3, "不同原图 URL 成功不证明缩略图已恢复");
      const url = "https://textures.example/small/er/recover.webp";
      h.cache.retryFailedUrl(url);
      h.cache.retryFailedUrl(url);
      await h.flush();
      assert.equal(first.isTextureReady, true);
      assert.equal(second.isTextureReady, true);
      assert.equal(healthy.isTextureReady, true);
      assert.equal(other.isTextureReady, false);
      assert.equal(
        h.requests.length,
        4,
        "重复成功信号和相同 LOD 副本共用一次重试，健康纹理保持复用"
      );
      assert.deepEqual([first.root.x, first.root.y, first.root.rotation], [143, 257, 0.08]);
      h.cache.retryFailedUrl(url);
      await h.flush();
      assert.equal(h.requests.length, 4, "已恢复纹理不会再次请求");
    });
  }
});
test("[Web/展映] 纹理恢复按浏览器资源 URL 匹配，域名大小写与默认端口不产生两套失败记录", async (t) => {
  const h = await createTextureRecoveryHarness(t);
  h.setStatus("canonical", 503);
  const card = h.card("canonical", () => undefined, "https://TEXTURES.example:443");
  await h.flush();
  assert.equal(card.isTextureReady, false);
  h.setStatus("canonical", 200);
  h.cache.retryFailedUrl("https://textures.example/small/al/canonical.webp");
  await h.flush();
  assert.equal(card.isTextureReady, true);
  assert.deepEqual(h.requests, Array(2).fill("https://textures.example/small/al/canonical.webp"));
  const ahead = "https://textures.example/small/ad/ahead.webp";
  h.setStatus("ahead", 404);
  h.cache.prefetchSources([ahead]);
  await settle();
  h.cache.prefetchSources([ahead, "https://textures.example/small/al/canonical.webp"]);
  await settle();
  const aheadCard = h.card("ahead");
  await h.flush();
  assert.equal(aheadCard.isTextureReady, false);
  assert.deepEqual(
    h.requests.filter((url) => url === ahead),
    [ahead],
    "预取失败与纹理加载共用失败记录，换一份列表或创建卡片都不再下载"
  );
});
test("[Web/展映] 来源暂停时复用已就绪纹理，即使压缩字节已经淘汰", async (t) => {
  const h = await createTextureRecoveryHarness(t, { maximumEntries: 6, maximumSourceBytes: 5 });
  const original = h.card("ready");
  await h.flush();
  h.card("more-recent");
  await h.flush();
  assert.equal(original.isTextureReady, true);
  assert.equal(h.cache.stats().sourceEntries, 1);
  h.setOffline(true);
  for (let i = 0; i < 3; i++) {
    h.card(`unreachable-${i}`);
    await h.flush();
  }
  const held = h.card("held");
  const duplicate = h.card("ready");
  await h.flush();
  assert.equal(held.isTextureReady, false);
  assert.equal(duplicate.isTextureReady, true);
  assert.equal(h.requests.length, 5, "相同贴图直接复用，新地址继续等待来源恢复");
});

test("[Web/展映] 图片成功信号解除来源暂停，CORS 仍失败时再次暂停且回收后不唤醒", async (t) => {
  const h = await createTextureRecoveryHarness(t, { maximumEntries: 6 });
  h.setOffline(true);
  const cards = [];
  for (let i = 0; i < 4; i++) {
    cards.push(h.card(`recovery-${i}`));
    await h.flush();
  }
  assert.equal(h.requests.length, 3);
  h.setOffline(false);
  h.cache.retryFailedUrl("https://textures.example/small/-3/recovery-3.webp");
  await h.flush();
  assert.equal(cards[3].isTextureReady, true, "尚未发请求、仅被来源暂停拦住的卡片也能恢复");
  assert.ok(cards.slice(0, 3).every((card) => !card.isTextureReady));
  h.setOffline(true);
  h.cache.retryFailedUrl("https://textures.example/small/-0/recovery-0.webp");
  await h.flush();
  assert.equal(h.requests.length, 5);
  await h.flush();
  assert.equal(h.requests.length, 5, "DOM 图片成功不保证 CORS 成功；再次失败不能自动循环");
  cards[0].destroy();
  h.setOffline(false);
  h.cache.retryFailedUrl("https://textures.example/small/-0/recovery-0.webp");
  await h.flush();
  assert.equal(h.requests.length, 5, "已回收卡片不会因迟到成功信号发起请求");
});
test("[Web/展映] 两种场景和三种排序原位更新元数据并保持卡片位置与纹理引用", async (t) => {
  for (const order of ["random", "latest", "oldest"] as const) {
    await t.test(`float/${order}`, (t) => {
      const h = createFloatSceneHarness(t, { count: 800 });
      const images = showImages(800);
      h.scene.setImages(images, "edited-float", order, true);
      h.advance(16);
      const positions = floatCardPositions(h.scene);
      const leases = h.activeLeases().map((entry) => entry.key);
      h.scene.setImages(
        images.map((image) => ({ ...image, title: "更新标题" })),
        "edited-float",
        order,
        true
      );
      h.advance(16);
      assert.equal(h.scene.stats().retainedDtos, 500);
      assert.ok(h.visibleItems().length > 0);
      assert.ok(h.visibleItems().every(({ image }) => image.title === "更新标题"));
      assert.deepEqual(floatCardPositions(h.scene), positions);
      assert.deepEqual(
        h.activeLeases().map((entry) => entry.key),
        leases
      );
    });
    await t.test(`waterfall/${order}`, (t) => {
      installPixiPaletteFixture(t);
      t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
      const target = createCameraTestElement(1440, 900);
      const images = showImages(800);
      let visible: readonly ShowPixiVisibleItem[] = [];
      let acquired = 0;
      let released = 0;
      const scene = new ShowPixiWaterfallScene({
        hasMore: false,
        width: 1440,
        height: 900,
        columns: 4,
        images,
        dataKey: "edited-waterfall",
        order,
        running: false,
        reducedMotion: false,
        speed: 28,
        inputElement: target.element,
        textureCache: {
          fitResidentLods: unchangedTextureLods,
          prefetchSources: () => undefined,
          acquire() {
            acquired++;
            return {
              release() {
                released++;
              }
            };
          }
        } as unknown as ShowPixiTextureCache,
        renderer: {} as Renderer,
        onNeedImages() {},
        onOpen() {},
        onManualVerticalMovement() {},
        onVisibleItems: (items) => {
          visible = items;
        },
        onColumnsChange: (columns) => columns
      });
      t.after(() => {
        scene.destroy();
        assert.equal(acquired, released);
        assert.equal(target.listenerCount(), 0);
      });
      const positions = () =>
        scene.root.children.map((root) => ({
          root,
          x: root.x,
          y: root.y,
          rotation: root.rotation
        }));
      const before = positions();
      const leases = { acquired, released };
      scene.setImages(
        images.map((image) => ({ ...image, title: "更新标题" })),
        "edited-waterfall",
        order,
        false
      );
      assert.equal(scene.stats().retainedDtos, 800);
      assert.ok(visible.length > 0);
      assert.ok(visible.every(({ image }) => image.title === "更新标题"));
      assert.deepEqual(positions(), before);
      assert.deepEqual({ acquired, released }, leases);
    });
  }
});
test("[Web/展映] float 导航位移保留拖动和惯性的指针类型，滚轮独立上报，捏合只调尺寸", async (t) => {
  for (const pointerType of ["mouse", "touch"]) {
    await t.test(pointerType, (t) => {
      const h = createFloatSceneHarness(t);
      h.target.emit("pointerdown", { clientY: 200, timeStamp: 0, pointerType });
      h.target.emit("pointermove", { clientY: 280, timeStamp: 16, pointerType });
      assert.deepEqual(h.movementPointerTypes, [pointerType]);
      h.target.emit("pointerup", { timeStamp: 20, pointerType });
      h.advance(1);
      assert.deepEqual(h.movementPointerTypes, [pointerType, pointerType]);
      h.movementPointerTypes.length = 0;
      h.target.emit("wheel", { deltaY: -120 });
      h.advance(1);
      assert.ok(h.movementPointerTypes.length > 0);
      assert.ok(h.movementPointerTypes.every((type) => type === undefined));
      if (pointerType !== "touch") return;
      // A second finger turns the drag into a pinch that only changes the size
      // step; the finger left afterwards stays inert and no capture leaks.
      h.movementPointerTypes.length = 0;
      const sizeIndex = h.scene.stats().floatSizeIndex!;
      h.target.emit("pointerdown", { pointerId: 1, clientX: 300, clientY: 400, timeStamp: 100, pointerType });
      h.target.emit("pointerdown", { pointerId: 2, clientX: 400, clientY: 400, timeStamp: 110, pointerType });
      h.target.emit("pointermove", { pointerId: 2, clientX: 600, clientY: 400, timeStamp: 400, pointerType });
      assert.equal(h.scene.stats().floatSizeIndex, sizeIndex + 1);
      assert.equal(h.scene.stats().activePointers, 2);
      h.target.emit("pointerup", { pointerId: 2, timeStamp: 420, pointerType });
      h.target.emit("pointermove", { pointerId: 1, clientX: 300, clientY: 600, timeStamp: 440, pointerType });
      h.target.emit("pointerup", { pointerId: 1, timeStamp: 460, pointerType });
      assert.deepEqual(h.movementPointerTypes, [], "捏合与剩余手指都不移动画面");
      assert.equal(h.scene.stats().activePointers, 0);
      assert.ok(!h.target.element.hasPointerCapture(1) && !h.target.element.hasPointerCapture(2));
    });
  }
});
test("[Web/展映] float 桌面三种尺寸保持等面积混排、卡片与候选上限、两端预取总预算", async (t) => {
  for (const sizeIndex of [0, defaultShowFloatSizeIndex, showFloatSizeStepCount - 1]) {
    await t.test(`档位 ${sizeIndex + 1}`, (t) => {
      const h = createFloatSceneHarness(t, { sizeIndex });
      const stats = h.scene.stats();
      assert.equal(stats.retainedDtos, 500);
      assert.ok(stats.activeSprites >= 4 && stats.activeSprites <= 180);
      const prefetches = h.activeLeases().length - stats.activeSprites;
      assert.ok(prefetches >= 12 && prefetches <= 36, "上下队列共享一个总预算");
      // Equal-area cards: the side varies within the size spread, and only a
      // card that would not fit the viewport is smaller.
      const side = showFloatStepSide(sizeIndex, 1440, 900);
      const sides = floatCardPositions(h.scene).map(
        (card) => Math.sqrt(card.width * card.height) / side
      );
      assert.ok(sides.every((ratio) => ratio <= 1.12 + 1e-9));
      assert.ok(sides.some((ratio) => ratio >= 0.88));
      if (sizeIndex === defaultShowFloatSizeIndex) {
        assert.ok(Math.min(...sides) < 0.95 && Math.max(...sides) > 1.05, "同档大小错落");
      }
      assert.ok(h.scene.stats().coverageRatio > 0);
    });
  }
});
test("[Web/展映] float 横竖长图保持真实比例，并在各视口保留完整图面的观看空间", async (t) => {
  for (const [width, height] of [
    [359, 800],
    [390, 844],
    [844, 390],
    [768, 1024],
    [1440, 900],
    [3840, 2160]
  ] as const) {
    await t.test(`${width}×${height}`, (t) => {
      const h = createFloatSceneHarness(t, { width, height, sizeIndex: 10 });
      const images = showImages(80).map((image, index) => ({
        ...image,
        width: index % 2 ? 3000 : 900,
        height: index % 2 ? 900 : 3000
      }));
      h.scene.setImages(images, "long-image-viewing", "latest", false);
      const cards = floatCardPositions(h.scene);
      assert.ok(cards.length > 0);
      for (const card of cards) {
        const ratio = card.width / card.height;
        assert.ok(Math.min(Math.abs(ratio - 3 / 10), Math.abs(ratio - 10 / 3)) < 1e-8);
        const cosine = Math.abs(Math.cos(card.rotation));
        const sine = Math.abs(Math.sin(card.rotation));
        assert.ok(card.width * cosine + card.height * sine < width);
        assert.ok(card.height * cosine + card.width * sine < height);
      }
    });
  }
});

test("[Web/展映] float 暂停时连续双向补图，保留反向预取并接管已加载纹理", (t) => {
  const h = createFloatSceneHarness(t);
  const initialCount = h.scene.stats().activeSprites;
  const prefetches = h.acquisitions.slice(initialCount);
  const reverseReserve = prefetches.slice(Math.ceil(prefetches.length / 2));
  assert.ok(reverseReserve.length >= 6);
  h.resolveTextures();
  h.dragBy(-2700);
  assert.ok(
    reverseReserve.every((entry) => entry.active),
    "向上移动不取消上方的反向储备"
  );
  assert.ok(h.acquisitions.some((entry) => entry.shared && entry.readyAtAcquire));
  const upwardRecycles = h.scene.stats().recycledSprites;
  assert.ok(upwardRecycles > 0);
  h.dragBy(2700);
  assert.ok(h.scene.stats().recycledSprites > upwardRecycles);
  assert.ok(
    reverseReserve.some((entry) => !entry.active),
    "向下移动消费事先保留的上方队列"
  );
  for (const delta of [-450, 450, -3600, 3600, -900, 900]) {
    h.dragBy(delta);
    // Both ends refill to the stream density, so the band keeps about the
    // same number of cards whichever way it moves. Random placement alone
    // moves the count by up to about a quarter; a drain or pile-up moves it
    // by half or more.
    const { activeSprites, visibleSprites } = h.scene.stats();
    assert.ok(Math.abs(activeSprites - initialCount) <= Math.max(4, initialCount * 0.4));
    assert.ok(visibleSprites > 0);
    assert.ok(h.activeLeases().length <= activeSprites + 36);
  }
  assert.ok(h.movements.some((delta) => delta > 0));
  assert.ok(h.movements.some((delta) => delta < 0));
  assert.equal(h.requests(), 0, "候选充足不因反向重复请求元数据");
});
test("[Web/展映] float 快速反向直接响应新滚轮方向，屏内卡片不跳位且暂停保持", (t) => {
  const h = createFloatSceneHarness(t);
  h.resolveTextures();
  h.target.emit("wheel", { deltaY: 360 });
  h.scene.update(16);
  const before = floatCardPositions(h.scene).filter((card) => card.y > 100 && card.y < 800);
  assert.ok(before.length > 0);
  const movementCount = h.movements.length;
  h.target.emit("wheel", { deltaY: -72 });
  h.scene.update(16);
  assert.ok(h.movements[movementCount] < 0, "不先抵消旧方向的剩余滚动量");
  for (const card of before) {
    assert.equal(card.root.x, card.x);
    assert.ok(card.root.y > card.y && card.root.y - card.y < 72);
    assert.equal((card.root.hitArea as Rectangle).width, card.width);
  }
  h.advance(120);
  // Cards still owed may enter the hidden band; cards already shown stay put.
  const settled = floatCardPositions(h.scene);
  h.advance(30);
  assert.deepEqual(
    settled.map(({ root }) => ({ x: root.x, y: root.y, rotation: root.rotation })),
    settled.map(({ x, y, rotation }) => ({ x, y, rotation }))
  );
});
test("[Web/展映] float 自动上浮与轻旋转保留，手动输入让位后无需等待恢复", (t) => {
  const h = createFloatSceneHarness(t);
  const card = floatCardPositions(h.scene).find((item) => item.y > 300 && item.y < 600);
  assert.ok(card);
  h.scene.setMotion(true, false);
  h.advance(30);
  assert.ok(card.root.y < card.y);
  assert.ok(Math.abs(card.root.rotation - card.rotation) > 0);
  assert.ok(Math.abs(card.root.rotation - card.rotation) <= (3 * Math.PI) / 180);
  h.target.emit("pointerdown", { clientY: 400, timeStamp: 100 });
  const heldY = card.root.y;
  h.advance(5);
  assert.equal(card.root.y, heldY);
  h.target.emit("pointerup", { timeStamp: 200 });
  h.scene.update(16);
  assert.ok(card.root.y < heldY, "无手动余量时下一帧即恢复自动上浮");
});
test("[Web/展映] float 按未消费候选数量补充并在有限池停止请求", async (t) => {
  for (const count of [100, 300]) {
    await t.test(`${count} 张候选`, (t) => {
      const h = createFloatSceneHarness(t, { count, hasMore: true });
      assert.equal(h.requests() > 0, count === 100);
    });
  }
});
test("[Web/展映] float 鼠标悬停平滑摆正，提前释放和完整释放均从当前角度继续", async (t) => {
  for (const frames of [4, 20]) {
    await t.test(`${frames} 帧后释放`, (t) => {
      const h = createFloatSceneHarness(t);
      h.scene.setMotion(true, false);
      h.advance(10);
      const card = floatCardPositions(h.scene).find(
        (item) => item.y > 200 && item.y < 700 && Math.abs(item.rotation) > 0.01
      )!;
      assert.ok(card);
      const heldY = card.root.y;
      card.root.emit("pointerover", pixiPointerEvent(card.x, card.y));
      h.advance(frames);
      assert.equal(card.root.y, heldY);
      assert.ok(Math.abs(card.root.rotation) < Math.abs(card.rotation));
      if (frames === 20) assert.ok(Math.abs(card.root.rotation) < 0.00001);
      const releasedAngle = card.root.rotation;
      card.root.emit("pointerout", pixiPointerEvent(card.x, card.y));
      h.advance(1);
      assert.ok(Math.abs(card.root.rotation - releasedAngle) < 0.001, "释放不能跳回旧倾角");
      assert.ok(card.root.y < heldY);
    });
  }
});
test("[Web/展映] 展映补图失败只等待显式重试，切换查询会取消旧请求并保留提交边界", async (t) => {
  const h = await createConfigStreamHarness(t);
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  function Probe({ theme }: { theme: string }) {
    current = useShowData({ ...emptyGalleryFilters, theme }, theme, "latest");
    return null;
  }
  await h.render(h.React.createElement(Probe, { theme: "first" }));
  await h.respond(0, { items: showImages(3), next_cursor: "next" });
  assert.equal(current.images.length, 3);
  await h.React.act(async () => current.loadMore());
  await h.respond(1, { error: "补图失败" }, 503);
  assert.ok(current.error);
  await h.React.act(async () => {
    for (let frame = 0; frame < 100; frame += 1) current.loadMore();
  });
  assert.equal(h.pending.length, 2, "场景逐帧补图信号不能变成网络重试循环");
  await h.React.act(async () => current.retry());
  assert.equal(h.pending.length, 3);
  assert.equal(
    new URL(h.pending[2].path, "https://img.example").searchParams.get("cursor"),
    "next"
  );
  await h.render(h.React.createElement(Probe, { theme: "second" }));
  assert.equal(h.pending[2].signal?.aborted, true);
  assert.equal(current.committedKey.split("#")[0], "first");
  await h.respond(2, { items: showImages(9), next_cursor: "stale" });
  assert.equal(current.committedKey.split("#")[0], "first", "旧请求晚到不能提交到新筛选");
  await h.respond(3, { items: showImages(1), next_cursor: null });
  assert.equal(current.committedKey.split("#")[0], "second");
  assert.equal(current.images.length, 1);
  await h.React.act(async () => current.loadMore());
  assert.equal(h.pending.length, 4, "有序游标耗尽后不重复首批");
});
test("[Web/展映] 编辑累计批次中的图片只原位更新目标并保持后续补图游标", async (t) => {
  for (const order of ["random", "latest", "oldest"] as const) {
    await t.test(order, async (t) => {
      const h = await createConfigStreamHarness(t, { honorAbort: false });
      const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
      let current!: ReturnType<typeof useShowData>;
      function Probe() {
        current = useShowData(emptyGalleryFilters, order, order);
        return null;
      }
      const initial = showImages(400);
      await h.render(h.React.createElement(Probe));
      await h.respond(0, { count: 200, items: initial.slice(0, 200), next_cursor: "page-2" });
      await h.React.act(async () => current.loadMore());
      await h.respond(1, { count: 100, items: initial.slice(200, 300), next_cursor: "page-3" });
      const before = current.images;
      const target = before[250]!;
      await h.React.act(async () => current.loadMore());
      await h.React.act(async () =>
        current.updateImage(
          editableImage(target.id, {
            ...target,
            title: "更新后的标题",
            theme: "changed"
          })
        )
      );
      assert.deepEqual(
        current.images.map(({ id }) => id),
        before.map(({ id }) => id)
      );
      assert.equal(current.images[250]!.title, "更新后的标题");
      assert.equal(current.images[250]!.width, target.width);
      for (const index of [0, 249, 251, 299])
        assert.strictEqual(current.images[index], before[index]);
      assert.equal(h.pending.length, 3);
      if (order !== "random") {
        assert.equal(
          new URL(h.pending[2]!.path, "https://img.example").searchParams.get("cursor"),
          "page-3"
        );
      }
      await h.respond(2, { count: 101, items: [target, ...initial.slice(300)], next_cursor: null });
      assert.equal(current.images.length, 300, "编辑前的响应已被隔离");
      await h.React.act(async () => current.loadMore());
      assert.equal(
        new URL(h.pending[3]!.path, "https://img.example").searchParams.get("cursor"),
        "page-3"
      );
      await h.respond(3, { items: initial.slice(300), next_cursor: null });
      assert.equal(current.images.length, 400);
      assert.equal(current.images[250]!.title, "更新后的标题");
      assert.equal(current.committedOrder, order);
    });
  }
});
test("[Web/展映] 定向回读按 ID 收敛连续编辑并保留失败前的已提交图片", async (t) => {
  const h = await createConfigStreamHarness(t, { honorAbort: false });
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  function Probe() {
    current = useShowData(emptyGalleryFilters, "targeted", "latest");
    return null;
  }
  const initial = showImages(3);
  await h.render(h.React.createElement(Probe));
  await h.respond(0, { items: initial, next_cursor: "next" });
  const preserved = current.images;
  const target = initial[1]!;
  await h.React.act(async () => current.refreshImage(target.id));
  const url = new URL(h.pending[1]!.path, "https://img.example");
  assert.equal(url.pathname, "/api/admin/images/snapshot");
  assert.deepEqual(JSON.parse(String(h.pending[1]!.body)), { ids: [target.id] });
  await h.React.act(async () => current.refreshImage(target.id));
  assert.equal(h.pending[1]!.signal?.aborted, true);
  await h.respond(2, { items: [editableImage(target.id, { ...target, title: "较新回读" })] });
  await h.respond(1, { items: [editableImage(target.id, { ...target, title: "过时回读" })] });
  assert.equal(current.images[1]!.title, "较新回读");
  await h.React.act(async () => current.refreshImage(target.id));
  await h.React.act(async () =>
    current.updateImage(editableImage(target.id, { ...target, title: "保存快照" }))
  );
  assert.equal(h.pending[3]!.signal?.aborted, true);
  await h.respond(3, { items: [editableImage(target.id, { ...target, title: "快照前回读" })] });
  assert.equal(current.images[1]!.title, "保存快照");
  await h.React.act(async () => current.refreshImage(target.id));
  await h.respond(4, { error: "暂时不可用" }, 503);
  assert.equal(current.images[1]!.title, "保存快照");
  await h.React.act(async () => current.refreshImage(target.id));
  await h.respond(5, { items: [editableImage(target.id, { ...target, title: "回读恢复" })] });
  assert.equal(current.images[1]!.title, "回读恢复");
  assert.strictEqual(current.images[0], preserved[0]);
  assert.strictEqual(current.images[2], preserved[2]);
  await h.React.act(async () => current.refreshImage(target.id));
  await h.render(null);
  assert.equal(h.pending[6]!.signal?.aborted, true);
  await h.respond(6, { items: [] });
});
test("[Web/展映] 退出筛选或删除只移除目标并隔离在途补图后继续同一游标", async (t) => {
  for (const action of ["edit", "trash", "missing", "refreshed-filter-mismatch"] as const) {
    await t.test(action, async (t) => {
      const h = await createConfigStreamHarness(t, { honorAbort: false });
      const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
      let current!: ReturnType<typeof useShowData>;
      function Probe() {
        current = useShowData({ ...emptyGalleryFilters, theme: "included" }, "filtered", "latest");
        return null;
      }
      const initial = showImages(3).map((image) => ({ ...image, theme: "included" }));
      await h.render(h.React.createElement(Probe));
      await h.respond(0, { items: initial, next_cursor: "next" });
      const preserved = current.images;
      await h.React.act(async () => current.loadMore());
      const target = initial[0]!;
      if (action === "edit") {
        await h.React.act(async () =>
          current.updateImage(editableImage(target.id, { ...target, theme: "excluded" }))
        );
      } else if (action === "trash") {
        await h.React.act(async () => current.removeImage(target.id));
        await h.React.act(async () => current.loadMore());
      } else {
        await h.React.act(async () => current.refreshImage(target.id));
        await h.respond(2, {
          items:
            action === "missing" ? []
            : [
              editableImage(target.id, { ...target, theme: "excluded" })
            ]
        });
      }
      assert.equal(h.pending[1]!.signal?.aborted, true);
      const resumedRequest = h.pending.at(-1)!;
      await h.React.act(async () => {
        current.removeImage(target.id);
      });
      assert.equal(resumedRequest.signal?.aborted, false, "重复删除回执不打断已恢复的补图流");
      await h.respond(1, { items: initial, next_cursor: "stale" });
      assert.deepEqual(
        current.images.map(({ id }) => id),
        initial.slice(1).map(({ id }) => id)
      );
      const nextRequest = h.pending.length - 1;
      assert.equal(
        new URL(h.pending[nextRequest]!.path, "https://img.example").searchParams.get("cursor"),
        "next"
      );
      await h.respond(nextRequest, { items: [showImages(4)[3]], next_cursor: null });
      assert.equal(current.images.length, 3);
      assert.strictEqual(current.images[0], preserved[1]);
      assert.strictEqual(current.images[1], preserved[2]);
      assert.equal(current.initialLoading, false);
    });
  }
});
test("[Web/展映] 分页前部插入图片后，末项回读仍按当前筛选保留且可再次入场", async (t) => {
  const h = await createConfigStreamHarness(t);
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  function Probe() {
    current = useShowData({ ...emptyGalleryFilters, theme: "included" }, "shifted", "latest");
    return null;
  }
  const all = showImages(201);
  const originalPage = all.slice(0, 200);
  const target = originalPage[199]!;
  const shiftedPage = [all[200]!, ...originalPage.slice(0, 199)];
  await h.render(h.React.createElement(Probe));
  await h.respond(0, { items: originalPage, next_cursor: null });
  await h.React.act(async () => current.refreshImage(target.id));
  // A page reload after insertion no longer contains the target. The ID read
  // still returns its current record, independent of where it is now sorted.
  const request = h.pending[1]!;
  const isSnapshot = request.path === "/api/admin/images/snapshot";
  await h.respond(
    1,
    isSnapshot
      ? { items: [editableImage(target.id, { ...target, theme: "included", title: "仍然有效" })] }
      : { items: shiftedPage, next_cursor: "shifted" }
  );
  assert.equal(current.images.find((image) => image.id === target.id)?.title, "仍然有效");
  assert.deepEqual(
    current.images.map((image) => image.id),
    originalPage.map((image) => image.id)
  );
  await h.React.act(async () =>
    current.loadMore({
      dataKey: current.committedKey,
      capacity: 20,
      available: 0,
      activeIds: [],
      consumedIds: originalPage.map((image) => image.id)
    })
  );
  await h.respond(2, { items: [target, ...shiftedPage], next_cursor: null });
  await h.React.act(async () =>
    current.loadMore({
      dataKey: current.committedKey,
      capacity: 20,
      available: 0,
      activeIds: [],
      consumedIds: current.images.map((image) => image.id)
    })
  );
  await h.respond(3, { items: [target], next_cursor: null });
  assert.ok(
    current.images.some((image) => image.id === target.id),
    "确认有效的图片不能被写入永久移除集合"
  );
});
test("[Web/展映] 编辑成员判断遵循包含、排除和自动设备筛选", () => {
  const image = editableImage(showImages(2)[1]!.id, {
    device: "pc",
    brightness: "dark",
    theme: "night",
    tags: ["blue", "stars"],
    author: "author"
  });
  for (const [filter, expected] of [
    [{ theme: "night,day" }, true],
    [{ theme: "!night" }, false],
    [{ tag: "red,stars" }, true],
    [{ tag: "red,green" }, false],
    [{ tag: "all:blue,stars" }, true],
    [{ tag: "all:red,stars" }, false],
    [{ author: "author" }, true],
    [{ author: "!author" }, false],
    [{ brightness: "light" }, false],
    [{ device: "mb" }, false]
  ] as const) {
    assert.equal(imageMatchesFilters(image, { ...emptyGalleryFilters, ...filter }, ""), expected);
  }
  assert.equal(
    imageMatchesFilters(
      image,
      { ...emptyGalleryFilters, device: "auto" },
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
    ),
    true
  );
  assert.equal(
    imageMatchesFilters(
      image,
      { ...emptyGalleryFilters, device: "auto" },
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile"
    ),
    false
  );
});
test("[Web/展映] 瀑布缩放保持视口四周 35% 驻留缓冲并按世界坐标换算", () => {
  const residence: ShowResidencePolicy = {
    horizontalOverscanScreens: 0.35,
    verticalOverscanScreens: 0.35
  };
  const window = showViewportWindow(
    { x: 120, y: 240 },
    { width: 800, height: 600 },
    2,
    residence
  );
  assert.deepEqual(window.visible, {
    left: 60,
    top: 120,
    right: 460,
    bottom: 420
  });
  assert.deepEqual(window.resident, {
    left: -80,
    top: 15,
    right: 600,
    bottom: 525
  });
  const zoomed = showViewportWindow(
    { x: -140, y: -30 },
    { width: 800, height: 600 },
    1,
    residence
  );
  assert.deepEqual(zoomed.resident, { left: -420, top: -240, right: 940, bottom: 780 });
});
test("[Web/展映] 展映乱序保持元素完整、可重现且不改写输入", () => {
  const source = showImages(4);
  const sourceIds = source.map((image) => image.id);
  const shuffle = () => {
    const values = [0.25, 0.75, 0.5];
    return shuffledImageBatch(source, () => values.shift() ?? 0)
      .map((image) => image.id);
  };
  const shuffledIds = shuffle();
  assert.deepEqual(
    source.map((image) => image.id),
    sourceIds
  );
  assert.equal(shuffledIds.length, sourceIds.length);
  assert.deepEqual(new Set(shuffledIds), new Set(sourceIds));
  assert.notDeepEqual(shuffledIds, sourceIds, "代表性随机输入必须实际改变顺序");
  assert.deepEqual(shuffle(), shuffledIds, "同一受控随机源必须得到可重现结果");
});
test("[Web/展映] 展映数据池先耗尽唯一图片再进行有界复用", () => {
  const pool = new ShowDataPool(10);
  pool.add(showImages(10));
  const claimed = Array.from({ length: 10 }, (_, index) => pool.claim(`slot-${index}`));
  assert.equal(new Set(claimed.map((image) => image?.id)).size, 10);
  assert.equal(pool.claim("overflow")?.id, claimed[0]?.id);
  pool.release("slot-4");
  assert.equal(pool.claim("replacement")?.id, claimed[4]?.id);
  assert.deepEqual(pool.snapshot(), { active: 11, available: 0, retained: 10 });
  pool.release("overflow");
  assert.deepEqual(pool.snapshot(), { active: 10, available: 0, retained: 10 });
  pool.release("slot-0");
  assert.equal(pool.snapshot().available, 0, "已消费候选可以复用，但不计入未消费数量");
  assert.equal(pool.claim("returned")?.id, claimed[0]?.id);
  assert.equal(pool.remove(claimed[0]!.id), true);
  assert.notEqual(pool.claim("after-remove")?.id, claimed[0]?.id);
  assert.deepEqual(pool.snapshot(), { active: 10, available: 0, retained: 9 });
});
test("[Web/展映] 展映有限图片池仍填满超密驻留窗口", () => {
  const pool = new ShowDataPool(4);
  pool.add(showImages(4));
  const controller = new ShowWindowController(pool);
  const viewport = { width: 736, height: 526 };
  controller.reconcile({ x: 0, y: 0 }, viewport, 0.25, {
    horizontalOverscanScreens: 0.5,
    verticalOverscanScreens: 0.5
  });
  const snapshot = controller.snapshot();
  assert.equal(snapshot.missingCards, 0);
  assert.ok(snapshot.cards.length > 4);
  assert.equal(new Set(snapshot.cards.map((card) => card.image.id)).size, 4);
  assert.deepEqual(pool.snapshot(), {
    active: snapshot.cards.length,
    available: 0,
    retained: 4
  });
});
test("[Web/展映] 展映长距离二维移动保持卡片有界并填满驻留区", () => {
  const pool = new ShowDataPool(800);
  pool.add(showImages(800));
  const controller = new ShowWindowController(pool);
  const viewport = { width: 1440, height: 900 };
  const density = showWaterfallDensity(1440);
  const denseScale = 1440 / density.normalMaximumColumns / 360;
  const residence: ShowResidencePolicy = {
    horizontalOverscanScreens: 0.35,
    verticalOverscanScreens: 0.35
  };
  let maximumCards = 0;
  let minimumCards = Number.POSITIVE_INFINITY;

  for (let step = 0; step < 1200; step += 1) {
    const camera = {
      x: Math.sin(step / 31) * 2200,
      y: step * 21 - 6000
    };
    controller.reconcile(camera, viewport, denseScale, residence);
    const snapshot = controller.snapshot();
    assert.ok(snapshot.activeColumns < 32);
    maximumCards = Math.max(maximumCards, snapshot.cards.length);
    minimumCards = Math.min(minimumCards, snapshot.cards.length);
    assert.equal(snapshot.missingCards, 0);
    assert.equal(
      new Set(snapshot.cards.map((card) => card.image.id)).size,
      snapshot.cards.length
    );
    const outside = snapshot.cards.find(
      (card) => !showRectsIntersect(
        showCardRect(card),
        snapshot.window.resident
      )
    );
    assert.equal(
      outside,
      undefined,
      JSON.stringify({ step, outside, resident: snapshot.window.resident })
    );
  }

  assert.ok(minimumCards > 20);
  assert.ok(maximumCards < 240);
  assert.ok(pool.snapshot().retained <= 800);
  assert.equal(pool.snapshot().active, controller.snapshot().cards.length);
});

test("[Web/展映] 瀑布在上下边缘间隙暂停保留候选，进入边缘只消费实际入场图片", () => {
  const viewport = { width: 808, height: 734 };
  const scale = viewport.width / (3 * 360);
  const residence: ShowResidencePolicy = {
    horizontalOverscanScreens: 0.35,
    verticalOverscanScreens: 0.35
  };
  for (const edge of ["top", "bottom"] as const) {
    const pool = new ShowDataPool(800);
    pool.setStreaming(true, false);
    pool.add(showImages(700));
    const controller = new ShowWindowController(pool);
    const camera = { x: -viewport.width / 6, y: 0 };
    controller.reconcile(camera, viewport, scale, residence);
    const column = controller.snapshot().cards.filter((card) => card.column === 0);
    assert.ok(column.length > 1);
    const boundary =
      edge === "top"
        ? column[0]!.y - 0.5
        : column.at(-1)!.y + column.at(-1)!.height + 0.5;
    camera.y =
      boundary * scale + (edge === "top"
        ? viewport.height * 0.35
        : -viewport.height * 1.35);
    controller.reconcile(camera, viewport, scale, residence);
    const before = controller.snapshot();
    const usage = pool.usage("paused");
    const revision = pool.revision;
    for (let frame = 0; frame < 1_000; frame += 1) {
      controller.reconcile(camera, viewport, scale, residence);
    }
    assert.deepEqual(controller.snapshot(), before, edge);
    assert.deepEqual(pool.usage("paused"), usage, edge);
    assert.equal(pool.revision, revision, edge);

    camera.y += (edge === "top" ? -8 : 8) * scale;
    controller.reconcile(camera, viewport, scale, residence);
    const previous = new Set(usage.consumedIds);
    const consumed = pool.usage("entered").consumedIds.filter((id) => !previous.has(id));
    const entered = controller
      .snapshot()
      .cards.map((card) => card.image.id)
      .filter((id) => !previous.has(id));
    assert.ok(entered.length > 0, edge);
    assert.deepEqual(new Set(consumed), new Set(entered), edge);
  }
});

test("[Web/展映] 展映远距离横移只保留驻留列并为回程生成新卡位", () => {
  const pool = new ShowDataPool(800);
  pool.add(showImages(800));
  const controller = new ShowWindowController(pool);
  const viewport = { width: 736, height: 526 };
  const residence: ShowResidencePolicy = {
    horizontalOverscanScreens: 0.35,
    verticalOverscanScreens: 0.35
  };
  controller.reconcile({ x: 0, y: 0 }, viewport, 1, residence);
  const initialKey = controller.snapshot().cards.find((card) => card.column === 0)?.key;
  assert.ok(initialKey);

  for (let step = 1; step <= 2_000; step += 1) {
    controller.reconcile(
      { x: step * 1_000, y: step * 3 },
      viewport,
      1,
      residence
    );
    const snapshot = controller.snapshot();
    assert.ok(snapshot.activeColumns < 32);
    assert.ok(snapshot.cards.length < 320);
    assert.equal(pool.snapshot().active, snapshot.cards.length);
  }

  controller.reconcile({ x: 0, y: 0 }, viewport, 1, residence);
  const reentryKey = controller.snapshot().cards.find((card) => card.column === 0)?.key;
  assert.ok(reentryKey);
  assert.notEqual(reentryKey, initialKey);
});
test("[Web/展映] 展映窗口清空时释放全部卡位与 DTO 强引用", () => {
  const pool = new ShowDataPool(300);
  pool.add(showImages(300));
  const controller = new ShowWindowController(pool);
  controller.reconcile({ x: 0, y: 0 }, { width: 736, height: 526 }, 1, {
    horizontalOverscanScreens: 0.35,
    verticalOverscanScreens: 0.35
  });
  assert.ok(pool.snapshot().active > 0);
  const unconsumed = pool.snapshot().available;
  controller.clear();
  assert.equal(controller.snapshot().cards.length, 0);
  assert.deepEqual(pool.snapshot(), { active: 0, available: unconsumed, retained: 300 });
  pool.clear();
  assert.deepEqual(pool.snapshot(), { active: 0, available: 0, retained: 0 });
});

test("[Web/展映] 首批向上选档，驻留容量释放后继续接收新候选", async (t) => {
  for (const [required, expected] of [
    [1, 200],
    [200, 200],
    [201, 500],
    [500, 500],
    [501, 800],
    [900, 800]
  ]) {
    assert.equal(imageBatchTier(required!, [200, 500, 800]), expected);
  }
  assert.equal(
    showInitialBatchLimit({
      width: 1440,
      height: 900,
      mode: "waterfall",
      columns: 40,
      floatSizeIndex: 0,
      device: "pc"
    }),
    800
  );
  const h = await createConfigStreamHarness(t);
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  function Probe() {
    current = useShowData(emptyGalleryFilters, "capacity", "latest", 800);
    return null;
  }
  const images = showImages(1600);
  await h.render(h.React.createElement(Probe));
  assert.equal(new URL(h.pending[0]!.path, "https://img.example").searchParams.get("limit"), "800");
  await h.respond(0, { items: images.slice(0, 800), next_cursor: "800" });
  await h.React.act(async () => current.loadMore());
  assert.equal(h.pending.length, 1, "容量不足时不能提前推进游标");
  for (let offset = 800; offset < 1600; offset += 100) {
    const active = current.images.slice(0, 10);
    await h.React.act(async () =>
      current.loadMore({
        dataKey: current.committedKey,
        activeIds: active.map((x) => x.id),
        consumedIds: current.images.map((x) => x.id),
        available: 0,
        capacity: 800
      })
    );
    const index: number = h.pending.length - 1;
    const params: URLSearchParams = new URL(h.pending[index]!.path, "https://img.example")
      .searchParams;
    assert.equal(params.get("limit"), "100");
    assert.equal(params.get("cursor"), String(offset));
    await h.respond(index, {
      items: images.slice(offset, offset + 100),
      next_cursor: offset + 100 < 1600 ? String(offset + 100) : null
    });
    assert.ok(current.images.length <= 800);
    assert.ok(
      active.every((item) => current.images.includes(item)),
      "当前屏内引用保持稳定"
    );
    assert.ok(current.images.some((item) => item.id === images[offset + 99]!.id));
  }
});

test("[Web/展映] 重复候选扫描有界并按游标续取，真实错误仍等待显式重试", async (t) => {
  const h = await createConfigStreamHarness(t);
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  function Probe() {
    current = useShowData(emptyGalleryFilters, "random", "random");
    return null;
  }
  const images = showImages(3);
  const original = structuredClone(images);
  await h.render(h.React.createElement(Probe));
  await h.respond(0, { items: images, next_cursor: "1" });
  assert.deepEqual(images, original, "洗牌只改变页面批次副本");
  assert.deepEqual(new Set(current.images.map((x) => x.id)), new Set(images.map((x) => x.id)));
  await h.React.act(async () => current.loadMore());
  for (let index = 1; index <= 4; index++)
    await h.respond(index, { items: images, next_cursor: String(index + 1) });
  assert.equal(current.error, null, "成功的重复批次不暂停播放");
  assert.equal(h.pending.length, 5, "一轮最多扫描四批，不自行发起下一轮");
  await h.React.act(async () => {
    for (let i = 0; i < 10; i++) current.loadMore();
  });
  assert.equal(h.pending.length, 6, "后续消费信号续扫，同一时刻只保留一个请求");
  assert.equal(new URL(h.pending[5]!.path, "https://img.example").searchParams.get("cursor"), "5");
  const fresh = { ...images[0]!, id: "fresh-candidate" };
  await h.respond(5, { items: [fresh], next_cursor: "6" });
  assert.equal(current.error, null);
  assert.ok(current.images.some((item) => item.id === fresh.id));
  await h.React.act(async () => current.loadMore());
  await h.respond(6, { error: "expired", code: "cursor_expired" }, 409);
  assert.ok(current.error);
  await h.React.act(async () => {
    for (let i = 0; i < 10; i++) current.loadMore();
  });
  assert.equal(h.pending.length, 7, "真实错误不会因场景消费信号自动重试");
  const round = current.committedKey;
  await h.React.act(async () => current.retry());
  assert.equal(new URL(h.pending[7]!.path, "https://img.example").searchParams.get("cursor"), null);
  await h.respond(7, { items: images, next_cursor: null });
  assert.notEqual(current.committedKey, round);
  await h.React.act(async () =>
    current.loadMore({
      dataKey: current.committedKey,
      activeIds: [],
      consumedIds: images.map((x) => x.id),
      available: 0,
      capacity: 800
    })
  );
  assert.equal(h.pending.length, 8, "有限小池本地复用，无首批网络循环");
});

test("[Web/展映] 四批重复后横移清空窗口，末页仅命中近期记录仍继续补图", async (t) => {
  const h = await createConfigStreamHarness(t);
  installPixiPaletteFixture(t);
  t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
  const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
  let current!: ReturnType<typeof useShowData>;
  let connectEmptyScene = false;
  let scene: ShowPixiWaterfallScene | undefined;
  const target = createCameraTestElement(1440, 900);
  function Probe() {
    current = useShowData(emptyGalleryFilters, "loop", "latest", 500);
    h.React.useEffect(() => {
      if (!connectEmptyScene) return;
      if (scene) scene.setImages(current.images, current.committedKey, "latest", current.hasMore);
      else
        scene = new ShowPixiWaterfallScene({
          width: 1440,
          height: 900,
          columns: 20,
          images: current.images,
          dataKey: current.committedKey,
          order: "latest",
          hasMore: current.hasMore,
          running: false,
          reducedMotion: false,
          speed: 28,
          inputElement: target.element,
          textureCache: {
            fitResidentLods: unchangedTextureLods,
            prefetchSources: () => undefined,
            acquire: () => ({ release() {} })
          } as unknown as ShowPixiTextureCache,
          renderer: {} as Renderer,
          onNeedImages: (usage) => current.loadMore(usage),
          onOpen() {},
          onManualVerticalMovement() {},
          onVisibleItems() {},
          onColumnsChange: (columns) => columns
        });
    }, [current.images, current.committedKey, current.hasMore]);
    return null;
  }
  t.after(() => scene?.destroy());
  const images = showImages(600);
  const consume = (activeIds: string[]) =>
    h.React.act(async () =>
      current.loadMore({
        dataKey: current.committedKey,
        activeIds,
        consumedIds: current.images.map((image) => image.id),
        available: 0,
        capacity: 800
      })
    );
  const respondPage = async (index: number, from: number, count = 100) => {
    const params = new URL(h.pending[index]!.path, "https://img.example").searchParams;
    assert.equal(params.get("cursor"), from ? String(from) : null);
    await h.respond(index, {
      items: images.slice(from, from + count),
      next_cursor: from + count < 600 ? String(from + count) : null
    });
  };
  await h.render(h.React.createElement(Probe));
  await respondPage(0, 0, 500);
  await consume(images.slice(100, 500).map((image) => image.id));
  await respondPage(1, 500);
  await consume(current.images.map((image) => image.id));
  await respondPage(2, 0);
  assert.equal(current.images.length, 600);
  await consume(current.images.map((image) => image.id));
  for (let index = 3; index <= 6; index++) await respondPage(index, (index - 2) * 100);
  assert.equal(h.pending.length, 7, "重复扫描有界让出");
  assert.equal(current.error, null);

  // A horizontal jump can release every old column. The empty scene's
  // demand arrives while the final page is still in flight.
  connectEmptyScene = true;
  await consume([]);
  assert.equal(current.images.length, 0);
  assert.equal(scene!.stats().activeSprites, 0);
  await respondPage(7, 500);
  assert.ok(scene!.stats().visibleSprites > 0, "末页的有效近期候选直接恢复空窗口");
  assert.equal(h.pending.length, 9, "成功的末页扫描完成后接续在途期间到达的空窗口需求");
  await respondPage(8, 0);
  assert.equal(current.error, null);
  assert.ok(current.images.length > 0);
  assert.ok(scene!.stats().visibleSprites > 0, "无需移动相机或显式重试即可重新填屏");
});

for (const [timing, following] of [
  ["before scene sync", "success"],
  ["before scene sync", "failure"],
  ["after scene sync", "success"],
  ["after scene sync", "failure"]
] as const) {
  test(`[Web/展映] 末页在 ${timing} 保留复用候选，后续 ${following} 不清空展示`, async (t) => {
    const h = await createConfigStreamHarness(t);
    installPixiPaletteFixture(t);
    t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
    const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
    let current!: ReturnType<typeof useShowData>;
    let scene: ShowPixiWaterfallScene | undefined;
    const target = createCameraTestElement(1440, 900);
    const usages: ReturnType<ShowDataPool["usage"]>[] = [];
    const synchronizedCounts: number[] = [];
    let now = 0;
    t.after(installProperties(performance, { now: () => now }));
    function Probe() {
      current = useShowData(emptyGalleryFilters, "fast-eof", "latest", 200);
      h.React.useEffect(() => {
        synchronizedCounts.push(current.images.length);
        if (scene) scene.setImages(current.images, current.committedKey, "latest", current.hasMore);
        else
          scene = new ShowPixiWaterfallScene({
            width: 1440,
            height: 900,
            columns: 40,
            images: current.images,
            dataKey: current.committedKey,
            order: "latest",
            hasMore: current.hasMore,
            running: false,
            reducedMotion: false,
            speed: 28,
            inputElement: target.element,
            textureCache: {
              fitResidentLods: unchangedTextureLods,
              prefetchSources: () => undefined,
              acquire: () => ({ release() {} })
            } as unknown as ShowPixiTextureCache,
            renderer: {} as Renderer,
            onNeedImages: (usage) => {
              usages.push(usage);
              current.loadMore(usage);
            },
            onOpen() {},
            onManualVerticalMovement() {},
            onVisibleItems() {},
            onColumnsChange: (columns) => columns
          });
      }, [current.images, current.committedKey, current.hasMore]);
      return null;
    }
    t.after(() => scene?.destroy());
    const images = showImages(200);
    await h.render(h.React.createElement(Probe));
    await h.respond(0, { items: images, next_cursor: "200" });
    assert.equal(h.pending.length, 2, "场景消费首批后发出唯一续批请求");
    assert.ok(scene!.stats().visibleSprites > 0);
    synchronizedCounts.length = 0;
    await h.React.act(async () => {
      target.emit("pointerdown", { clientX: 100, clientY: 100, timeStamp: 0 });
      target.emit("pointermove", { clientX: 10_100, clientY: 100, timeStamp: 16 });
      now += 100;
      scene!.update(16);
      assert.equal(usages.at(-1)!.activeIds.length, 0, "横移释放所有活动卡位");
      assert.equal(usages.at(-1)!.consumedIds.length, 200, "消费快照来自真实场景");
      if (timing === "before scene sync") {
        // Keep the response and retirement in the same React batch: the scene
        // never observes the intermediate empty images array.
        h.pending[1]!.resolve(Response.json({ items: images.slice(0, 100), next_cursor: null }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    if (timing === "after scene sync") {
      await h.respond(1, { items: images.slice(0, 100), next_cursor: null });
    }
    await h.flush();
    assert.equal(current.images.length, 100, "刚复用的末页不被旧消费快照再次退役");
    assert.equal(
      synchronizedCounts.includes(0),
      timing === "after scene sync",
      "固定场景是否收到中间空池"
    );
    assert.ok(scene!.stats().visibleSprites > 0, "不依赖额外环回响应即可恢复填屏");
    assert.equal(h.pending.length, 3, "后续补图仍只保留一个请求");
    await h.respond(
      2,
      following === "success"
        ? {
            items: showImages(100).map((image) => ({ ...image, id: `next-${image.id}` })),
            next_cursor: null
          }
        : { error: "unavailable" },
      following === "success" ? 200 : 503
    );
    assert.ok(scene!.stats().visibleSprites > 0, "后续请求结果不移除已恢复的活动候选");
    assert.ok(current.images.length >= 100);
    assert.equal(Boolean(current.error), following === "failure");
    const count = h.pending.length;
    await h.React.act(async () => {
      for (let frame = 0; frame < 10; frame++) scene!.update(16);
    });
    assert.equal(h.pending.length, count);
  });
}

for (const ending of ["fresh page", "recent EOF"] as const) {
  test(`[Web/展映] 空窗口多轮续扫在 ${ending} 恢复填屏并隔离取消和真实错误`, async (t) => {
    const h = await createConfigStreamHarness(t, { honorAbort: false });
    installPixiPaletteFixture(t);
    t.after(installProperties(globalThis, { devicePixelRatio: 1 }));
    const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
    let current!: ReturnType<typeof useShowData>;
    let connectEmptyScene = false;
    let scene: ShowPixiWaterfallScene | undefined;
    const target = createCameraTestElement(1440, 900);
    function Probe({ source = "empty-scan" }: { source?: string }) {
      current = useShowData(emptyGalleryFilters, source, "latest", 800);
      h.React.useEffect(() => {
        if (!connectEmptyScene) return;
        if (scene) scene.setImages(current.images, current.committedKey, "latest", current.hasMore);
        else
          scene = new ShowPixiWaterfallScene({
            width: 1440,
            height: 900,
            columns: 40,
            images: current.images,
            dataKey: current.committedKey,
            order: "latest",
            hasMore: current.hasMore,
            running: false,
            reducedMotion: false,
            speed: 28,
            inputElement: target.element,
            textureCache: {
              fitResidentLods: unchangedTextureLods,
              prefetchSources: () => undefined,
              acquire: () => ({ release() {} })
            } as unknown as ShowPixiTextureCache,
            renderer: {} as Renderer,
            onNeedImages: (usage) => current.loadMore(usage),
            onOpen() {},
            onManualVerticalMovement() {},
            onVisibleItems() {},
            onColumnsChange: (columns) => columns
          });
      }, [current.images, current.committedKey, current.hasMore]);
      return null;
    }
    t.after(() => scene?.destroy());
    const images = showImages(900);
    await h.render(h.React.createElement(Probe, {}));
    await h.respond(0, { items: images.slice(0, 800), next_cursor: "800" });
    connectEmptyScene = true;
    await h.React.act(async () =>
      current.loadMore({
        dataKey: current.committedKey,
        activeIds: [],
        consumedIds: current.images.map((image) => image.id),
        available: 0,
        capacity: 800
      })
    );
    assert.equal(scene!.stats().visibleSprites, 0);
    for (let index = 1; index <= 12; index++) {
      assert.equal(h.pending.length, index + 1, "空窗口在四批预算之后仍有唯一后续请求");
      await h.respond(index, {
        items: images.slice(((index - 1) % 8) * 100, (((index - 1) % 8) + 1) * 100),
        next_cursor: String(800 + index * 100)
      });
      assert.equal(current.error, null);
    }
    await h.respond(
      13,
      ending === "recent EOF"
        ? { items: images.slice(0, 100), next_cursor: null }
        : { items: images.slice(800), next_cursor: "fresh" }
    );
    assert.ok(scene!.stats().visibleSprites > 0, "无需再次移动或人工重试即可填屏");
    const inFlight = h.pending.length - 1;
    await h.respond(inFlight, { error: "unavailable" }, 503);
    assert.ok(current.error);
    const stopped = h.pending.length;
    await h.React.act(async () => {
      for (let frame = 0; frame < 100; frame++) scene!.update(16);
    });
    await h.flush();
    assert.equal(h.pending.length, stopped, "真实失败后不自动续扫");
    await h.React.act(async () => current.retry());
    const retryIndex = h.pending.length - 1;
    await h.render(h.React.createElement(Probe, { source: "replacement" }));
    assert.equal(h.pending[retryIndex]!.signal?.aborted, true);
    await h.respond(retryIndex, { items: images, next_cursor: "late" });
    assert.notEqual(current.committedKey.split("#")[0], "replacement");
    await h.respond(h.pending.length - 1, { items: images.slice(0, 3), next_cursor: null });
    assert.equal(current.committedKey.split("#")[0], "replacement");
  });
}

for (const action of ["source", "disable", "unmount", "eof", "removed-eof"] as const) {
  test(`[Web/展映] 空窗口分轮续扫在 ${action} 时取消且不遗留请求`, async (t) => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const h = await createConfigStreamHarness(t);
    // Linkedom's window forwards property definitions to Node globals. Shadow
    // only the browser clock so React's real zero-delay flush remains runnable.
    const clockWindow = Object.create(h.window) as Window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: clockWindow
    });
    t.after(() => {
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else Reflect.deleteProperty(globalThis, "window");
    });
    const clock = installControlledClock(t, clockWindow, { minimumControlledDelayMs: 0 });
    const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
    let current!: ReturnType<typeof useShowData>;
    function Probe({ source = "scan", enabled = true }: { source?: string; enabled?: boolean }) {
      current = useShowData(emptyGalleryFilters, source, "latest", 200, enabled);
      return null;
    }
    const images = showImages(3);
    await h.render(h.React.createElement(Probe));
    await h.respond(0, { items: images, next_cursor: "1" });
    await h.React.act(async () =>
      current.loadMore({
        dataKey: current.committedKey,
        activeIds: [],
        consumedIds: images.map((image) => image.id),
        available: 0,
        capacity: 800
      })
    );
    for (let i = 1; i <= 4; i++) await h.respond(i, { items: images, next_cursor: String(i + 1) });
    assert.equal(h.pending.length, 5, "四批后先让出任务队列");
    assert.equal(clock.pendingCount(), 1, "只保留一个空窗口续扫任务");
    if (action === "source") await h.render(h.React.createElement(Probe, { source: "new" }));
    else if (action === "disable") await h.render(h.React.createElement(Probe, { enabled: false }));
    else if (action === "unmount") await h.render(null);
    else {
      await h.React.act(async () => clock.advanceBy(0));
      assert.equal(h.pending.length, 6);
      assert.equal(
        new URL(h.pending[5]!.path, "https://img.example").searchParams.get("cursor"),
        "5"
      );
      if (action === "removed-eof") {
        await h.React.act(async () => {
          for (const image of images) current.removeImage(image.id);
        });
      }
      await h.respond(5, { items: action === "removed-eof" ? images : [], next_cursor: null });
      assert.equal(current.images.length, 0, "空末页和已移除候选均不会被重新接纳");
    }
    assert.equal(clock.pendingCount(), 0);
    const stopped = h.pending.length;
    await h.React.act(async () => clock.advanceBy(10_000));
    await h.flush();
    assert.equal(h.pending.length, stopped);
    assert.equal(current.error, null);
  });
}

test("[Web/展映] 编辑与删除在途替换仍能提交当前排序", async (t) => {
  for (const operation of ["update", "remove"] as const)
    await t.test(operation, async (t) => {
      const h = await createConfigStreamHarness(t, { honorAbort: false });
      const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
      let current!: ReturnType<typeof useShowData>;
      function Probe({ order }: { order: "latest" | "oldest" }) {
        current = useShowData(emptyGalleryFilters, order, order);
        return null;
      }
      await h.render(h.React.createElement(Probe, { order: "latest" }));
      await h.respond(0, { items: showImages(3), next_cursor: "next" });
      await h.render(h.React.createElement(Probe, { order: "oldest" }));
      const id = current.images[0]!.id;
      await h.React.act(async () => {
        if (operation === "update") current.updateImage(editableImage(id, { title: "confirmed" }));
        else current.removeImage(id);
      });
      assert.equal(h.pending[1]!.signal?.aborted, true);
      await h.respond(1, { items: showImages(2), next_cursor: "stale" });
      await h.respond(2, { items: showImages(4), next_cursor: null });
      assert.equal(current.committedOrder, "oldest");
      assert.equal(current.initialLoading, false);
      if (operation === "update")
        assert.equal(current.images.find((x) => x.id === id)?.title, "confirmed");
      else assert.equal(current.images.length, 3);
    });
});

test("[Web/展映] 不同图片操作保留各自尚未完成的确认回读", async (t) => {
  for (const operation of ["update", "remove", "refresh"] as const)
    await t.test(operation, async (t) => {
      const h = await createConfigStreamHarness(t, { honorAbort: false });
      const { useShowData } = await import("../../../packages/web/src/pages/show/useShowData.ts");
      let current!: ReturnType<typeof useShowData>;
      function Probe() {
        current = useShowData(emptyGalleryFilters, "latest", "latest");
        return null;
      }
      const images = showImages(3);
      await h.render(h.React.createElement(Probe));
      await h.respond(0, { items: images, next_cursor: null });
      await h.React.act(async () => current.refreshImage(images[0]!.id));
      await h.React.act(async () => {
        if (operation === "update")
          current.updateImage(editableImage(images[1]!.id, { ...images[1]!, title: "B" }));
        else if (operation === "remove") current.removeImage(images[1]!.id);
        else current.refreshImage(images[1]!.id);
      });
      assert.equal(h.pending[1]!.signal?.aborted, false);
      await h.respond(1, {
        items: [editableImage(images[0]!.id, { ...images[0]!, title: "A refreshed" })]
      });
      assert.equal(current.images.find((x) => x.id === images[0]!.id)?.title, "A refreshed");
      if (operation === "refresh")
        await h.respond(2, { items: [editableImage(images[1]!.id, images[1]!)] });
    });
});

test("[Web/展映] 漂浮与星群删除释放卡片，星群故障恢复保留编辑权威性", async (t) => {
  const h = createFloatSceneHarness(t, { count: 80, hasMore: true, sizeIndex: 0 });
  const id = h.visibleItems()[0]!.image.id;
  h.scene.setImages(
    showImages(80).filter((x) => x.id !== id),
    "desktop-float",
    "latest",
    true
  );
  h.advance(20);
  assert.ok(h.visibleItems().every((item) => item.image.id !== id));
  assert.ok(h.visibleItems().length > 0);

  await t.test("星群图片流与场景同步", async (t) => {
    const h = await createConfigStreamHarness(t, { honorAbort: false });
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { queryKeys } = await import("../../../packages/web/src/lib/api/query-keys.ts");
    const { QueryErrorState } = await import("../../../packages/web/src/components/feedback/QueryErrorState.tsx");
    const { useShowClusters } = await import("../../../packages/web/src/pages/show/useShowClusters.ts");
    const { ShowPixiClusterScene } = await import("../../../packages/web/src/pages/show/pixi/show-pixi-cluster-scene.ts");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    t.after(() => client.clear());
    const themes = [
      { slug: "main", display_name: "主分类", image_count: 100 },
      { slug: "single", display_name: "单图分类", image_count: 1 }
    ];
    client.setQueryData(queryKeys.galleryFacets, { themes, tags: [], authors: [] });
    client.setQueryData([...queryKeys.galleryStats, ""], { themes, tags: [], authors: [], total_images: 101 });
    // 仅替代无 GPU 环境里的光晕画布；实际图片流、场景和卡片生命周期照常运行。
    t.mock.method(Object.getPrototypeOf(h.document.createElement("canvas")), "getContext", () => ({
      createRadialGradient: () => ({
        addColorStop(_offset: number, color: string) {
          assert.ok(color.trim(), "异步初始化使用公共颜色，不依赖仍处于星群模式的宿主 class");
        }
      }),
      fillRect() {}
    }));
    t.mock.method(Texture, "from", () => new Texture());
    t.mock.method(Math, "random", () => 0.5);
    const target = h.document.createElement("div") as unknown as HTMLElement;
    let leases = 0;
    let visibleItems: readonly ShowPixiVisibleItem[] = [];
    let focus: { key: string; name: string; total: number } | null = null;
    const focusedCluster = () => focus;
    let current!: ReturnType<typeof useShowClusters>;
    const navigation: number[] = [];
    const scene = new ShowPixiClusterScene({
      width: 1440,
      height: 900,
      clusters: [],
      dataKey: "",
      inputElement: target,
      textureCache: {
        fitResidentLods: unchangedTextureLods,
        prefetchSources: () => undefined,
        acquire: () => {
          leases++;
          return { release() { leases--; } };
        }
      } as unknown as ShowPixiTextureCache,
      renderer: {} as Renderer,
      running: false,
      reducedMotion: false,
      speed: 28,
      onNeedClusterImages: (key, retainedIds) => current.needImages(key, retainedIds),
      onClusterFocusChange: (value) => { focus = value; },
      onOpen() {},
      onVisibleItems: (items) => { visibleItems = items; },
      onManualVerticalMovement: (delta) => navigation.push(delta)
    });
    t.after(() => {
      scene.destroy();
      assert.equal(leases, 0);
    });
    function Probe({ enabled = true }: { enabled?: boolean }) {
      current = useShowClusters("theme", "latest", enabled);
      h.React.useEffect(
        () => scene.setClusters(current.clusters, current.dataKey),
        [current.clusters, current.dataKey]
      );
      return current.error
        ? h.React.createElement(QueryErrorState, { error: current.error, onRetry: current.retry })
        : null;
    }
    const render = (enabled = true) => h.render(
      h.React.createElement(QueryClientProvider, { client }, h.React.createElement(Probe, { enabled }))
    );
    const advance = async () => h.React.act(async () => {
      for (let frame = 0; frame < 120; frame++) scene.update(16);
    });
    // The error state also offers to copy its details; retry is the recovery entry.
    const retryButton = () => [...h.document.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("重试"))!;
    const images = showImages(101);
    await render();
    await h.respond(0, { items: images.slice(0, 100), next_cursor: null });
    await h.respond(1, { error: "分类读取失败" }, 503);
    assert.ok(h.document.querySelector('[role="alert"]'), "部分首批成功仍须显示恢复入口");
    await advance();
    assert.equal(h.pending.length, 2, "失败分类不自动轮询");
    await h.React.act(async () => retryButton().click());
    const retryDataKey = current.dataKey;
    assert.equal(current.loading, false, "部分失败重试期间保留已展示画面");
    const heldImages = current.clusters[0]!.images;
    await h.respond(2, { items: [images[100]], next_cursor: null });
    assert.equal(current.dataKey, retryDataKey);
    assert.equal(current.clusters[0]!.images, heldImages, "重试失败分类保留成功分类的图片与场景身份");
    assert.equal(scene.stats().retainedDtos, 101, "首批失败分类重试成功后加入已有场景");
    assert.equal(h.document.querySelector('[role="alert"]'), null);
    await advance();
    assert.ok(scene.stats().activeSprites > 0);
    const retainedIds = images.slice(0, 45).map((image) => image.id);
    await h.React.act(async () => current.needImages("theme:main", retainedIds));
    await h.respond(3, { error: "续取失败" }, 503);
    assert.ok(h.document.querySelector('[role="alert"]'), "已有星团时续取失败仍可见");
    await h.React.act(async () => {
      for (let frame = 0; frame < 100; frame++) current.needImages("theme:main", retainedIds);
    });
    assert.equal(h.pending.length, 4);
    await h.React.act(async () => retryButton().click());
    await h.respond(4, { items: images.slice(0, 100), next_cursor: null });
    assert.equal(current.dataKey, retryDataKey, "续页重试不重建星群");
    assert.equal(h.document.querySelector('[role="alert"]'), null);

    await h.React.act(async () => current.needImages("theme:main", retainedIds));
    await h.React.act(async () => {
      current.updateImage(editableImage(images[0]!.id, { ...images[0]!, theme: "main", title: "已确认标题" }));
      current.updateImage(editableImage(images[2]!.id, { ...images[2]!, theme: "single" }));
      current.removeImage(images[1]!.id);
      current.needImages("theme:main", retainedIds);
    });
    assert.equal(h.pending.length, 6, "编辑发布不能为同一星团创建并发续页");
    await h.respond(5, { items: images.slice(0, 100), next_cursor: null });
    const admitted = current.clusters.flatMap((cluster) => cluster.images);
    assert.ok(admitted.every((image) => image.id !== images[1]!.id), "迟到分页不能复活已删除图片");
    assert.ok(admitted.every((image) => image.id !== images[2]!.id), "改到别的分类的图片离开原星团，迟到分页不能接回");
    assert.ok(admitted.filter((image) => image.id === images[0]!.id).every((image) => image.title === "已确认标题"));

    await h.React.act(async () => current.refreshImage(images[0]!.id));
    assert.equal(h.pending[6]!.path, "/api/admin/images/snapshot");
    assert.deepEqual(JSON.parse(String(h.pending[6]!.body)), { ids: [images[0]!.id] });
    await h.React.act(async () => current.refreshImage(images[0]!.id));
    assert.equal(h.pending[6]!.signal?.aborted, true);
    await h.respond(7, { items: [editableImage(images[0]!.id, { ...images[0]!, theme: "main", title: "最新回读" })] });
    await h.respond(6, { items: [editableImage(images[0]!.id, { ...images[0]!, theme: "main", title: "过时回读" })] });
    assert.equal(current.clusters[0]!.images[0]!.title, "最新回读");
    await h.React.act(async () => current.refreshImage(images[0]!.id));
    await h.respond(8, { error: "回读拒绝" }, 403);
    assert.equal(current.clusters[0]!.images[0]!.title, "最新回读", "失败不移除已提交图片");

    const queuedImages = showImages(601);
    for (let page = 1; page <= 4; page++) {
      const request = h.pending.length;
      await h.React.act(async () => current.needImages("theme:main", retainedIds));
      await h.respond(request, {
        items: queuedImages.slice(page * 100 + 1, page * 100 + 101),
        next_cursor: `page-${page}`
      });
      assert.ok(current.clusters[0]!.images.length <= 360, "保留驻留图仍受原 DTO 上限约束");
    }
    assert.ok(current.clusters[0]!.images.some((image) => image.id === images[0]!.id), "续取截断后仍保留槽位持有的旧图");
    await advance();
    // 两指不会同时落下：先落下的手指在确认距离内的位移不能唤出导航，否则放大时导航会先出现再收起。
    Object.assign(target, { setPointerCapture() {} });
    const touch = (type: string, pointerId: number, y: number) => {
      const event = new window.Event(type);
      Object.assign(event, { pointerId, pointerType: "touch", button: 0, buttons: 1, clientX: 700, clientY: y });
      target.dispatchEvent(event);
    };
    navigation.length = 0;
    touch("pointerdown", 1, 400);
    touch("pointermove", 1, 420);
    touch("pointerdown", 2, 300);
    touch("pointermove", 1, 430);
    touch("pointermove", 2, 290);
    touch("pointerup", 1, 430);
    touch("pointerup", 2, 290);
    assert.ok(navigation.length > 0 && navigation.every((delta) => delta > 0), "捏合放大只收起导航");
    navigation.length = 0;
    touch("pointerdown", 3, 300);
    touch("pointermove", 3, 320);
    assert.deepEqual(navigation, [], "单指拖动未走过确认距离前不推动导航");
    touch("pointermove", 3, 345);
    assert.deepEqual(navigation, [-45], "走过确认距离后补交暂存的位移");
    touch("pointerup", 3, 345);
    await advance();
    scene.command({ type: "zoom", direction: 1 });
    assert.ok(focus);
    if (focusedCluster()?.key !== "theme:main") scene.command({ type: "step", direction: 1 });
    await advance();
    await advance();
    const requestsBeforeNames = h.pending.length;
    await h.React.act(async () => {
      client.setQueryData(queryKeys.galleryFacets, {
        themes: themes.map((theme) => ({ ...theme, display_name: `${theme.display_name}更新` })),
        tags: [], authors: []
      });
    });
    await h.flush();
    assert.equal(focusedCluster()?.name, "主分类更新", "词表更新同步当前星团名称与导航摘要");
    assert.equal(h.pending.length, requestsBeforeNames, "名称更新不重新加载星团图片");
    const visible = visibleItems[0]!;
    assert.ok(visible);
    const visibleIds = visibleItems.map((item) => item.image.id);
    await h.React.act(async () => current.updateImage(
      editableImage(visible.image.id, { ...visible.image, theme: "main", title: "暂停时编辑旧卡片" })
    ));
    await advance();
    assert.deepEqual(visibleItems.map((item) => item.image.id), visibleIds, "暂停期间可见集合保持不变");
    assert.equal(
      visibleItems.find((item) => item.image.id === visible.image.id)?.image.title,
      "暂停时编辑旧卡片",
      "同 ID 编辑也重新发布键盘与读屏代理数据"
    );
    scene.command({ type: "exit" });
    await advance();
    const orbit = scene.root.children.find((child) => child instanceof Graphics) as Graphics;
    assert.ok(orbit.context.instructions.length > 0);
    await h.React.act(async () => {
      for (const image of queuedImages) current.removeImage(image.id);
    });
    assert.equal(orbit.context.instructions.length, 0, "同一发布移除全部星团时立即清除环线");
    await advance();
    assert.equal(scene.stats().activeSprites, 0, "末图删除后销毁整个星团的卡片");
    assert.equal(scene.stats().retainedDtos, 0);
    assert.equal(leases, 0);
    assert.equal(focus, null);
    assert.deepEqual(visibleItems, []);
    const countBeforeRetry = h.pending.length;
    await h.React.act(async () => current.retry());
    assert.equal(h.pending.length, countBeforeRetry, "没有失败项时重试不重建或重新接纳删除结果");
    assert.equal(current.loading, false, "没有失败项时重试不进入加载状态");
    await render(false);
    await render();
    await h.respond(13, { error: "分类读取失败" }, 503);
    await h.respond(14, { error: "分类读取失败" }, 503);
    assert.ok(current.error);
    assert.equal(current.loading, false);
    await h.React.act(async () => current.retry());
    assert.equal(current.error, null);
    assert.equal(current.loading, true, "全部首批失败后，重试挂起期间显示加载而非空结果");
    await h.respond(15, { items: [images[0]], next_cursor: null });
    assert.equal(current.loading, true, "等待所有首批重试返回后才发布星群");
    await h.respond(16, { items: [images[100]], next_cursor: null });
    assert.equal(current.loading, false);
    assert.equal(current.clusters.length, 2);
    await h.React.act(async () => current.refreshImage(images[0]!.id));
    await render(false);
    assert.equal(h.pending[17]!.signal?.aborted, true, "退出星群取消定向回读");
    await h.respond(17, { items: [editableImage(images[0]!.id)] });
    assert.deepEqual(current.clusters, []);
  });
});
