import { ImageSource, Texture } from "pixi.js";
import { countImageLoadFailure } from "../../../lib/analytics/analytics.js";
import { requestWithDeadline } from "../../../lib/api/request-deadline.js";
import type { ShowPixiTextureStats } from "./show-pixi-types.js";

type TextureListener = (
  texture: Texture | null,
  retryable: boolean,
  availabilityRevision: number
) => void;

type TextureEntry = {
  key: string;
  url: string;
  state: "queued" | "loading" | "ready";
  texture: Texture | null;
  bitmap: ImageBitmap | null;
  controller: AbortController | null;
  listeners: Set<TextureListener>;
  references: number;
  pixelWidth: number;
  pixelHeight: number;
  sourceRatio: number;
  reservedPixels: number;
  touchedAt: number;
};

export type ShowPixiTextureLod = {
  pixelWidth: number;
  pixelHeight: number;
  sourceRatio?: number;
};

class TextureTransportError extends Error {}

export type ShowPixiTextureLease = {
  release: () => void;
};

export type ShowPixiTextureCacheOptions = {
  maximumEntries: number;
  maximumPixels: number;
  maximumInFlight: number;
  maximumUnreferenced: number;
  maximumSourceBytes: number;
  generateMipmaps: boolean;
};

const safePixels = (value: number) => (Number.isFinite(value) ? Math.max(1, Math.round(value)) : 1);

// A transport pause ends on its own after this delay, doubling while failures
// continue, up to the maximum.
const transportRetryInitialMs = 2_000;
const transportRetryMaximumMs = 60_000;

// The full mip chain costs at most 1 + 1/4 + 1/16 + ... = 4/3 texels.
const mipmappedPixels = (basePixels: number, generateMipmaps: boolean) =>
  generateMipmaps
    ? Math.ceil(safePixels(basePixels) * 4 / 3)
    : safePixels(basePixels);

const normalizedLod = (lod: ShowPixiTextureLod) => {
  const sourceRatio = lod.sourceRatio;
  return {
    pixelWidth: Math.min(512, Math.max(1, Math.round(lod.pixelWidth))),
    pixelHeight: Math.min(1_024, Math.max(1, Math.round(lod.pixelHeight))),
    sourceRatio:
      sourceRatio !== undefined
        && Number.isFinite(sourceRatio)
        && sourceRatio > 0
        ? sourceRatio
        : lod.pixelHeight / Math.max(1, lod.pixelWidth)
  };
};

function coverSourceRectangle(
  width: number,
  height: number,
  targetRatio: number
) {
  const sourceRatio = height / Math.max(1, width);
  let x = 0;
  let y = 0;
  let cropWidth = width;
  let cropHeight = height;
  if (sourceRatio > targetRatio) {
    cropHeight = Math.max(1, Math.round(width * targetRatio));
    y = Math.max(0, Math.floor((height - cropHeight) / 2));
  } else if (sourceRatio < targetRatio) {
    cropWidth = Math.max(1, Math.round(height / targetRatio));
    x = Math.max(0, Math.floor((width - cropWidth) / 2));
  }
  return { x, y, width: cropWidth, height: cropHeight };
}

async function resizedBitmap(blob: Blob, lod: ReturnType<typeof normalizedLod>) {
  const targetRatio = lod.pixelHeight / lod.pixelWidth;
  if (Math.abs(lod.sourceRatio - targetRatio) < 0.002) {
    return createImageBitmap(blob, {
      resizeWidth: lod.pixelWidth,
      resizeHeight: lod.pixelHeight,
      resizeQuality: "high"
    });
  }
  // Match the former card's cover crop. Decode only uncommon extreme aspect
  // ratios through a centered crop so the rounded WebGL fill keeps the same
  // geometry without stretching the picture into the capped card ratio.
  const source = await createImageBitmap(blob);
  try {
    const crop = coverSourceRectangle(source.width, source.height, targetRatio);
    return await createImageBitmap(source, crop.x, crop.y, crop.width, crop.height, {
      resizeWidth: lod.pixelWidth,
      resizeHeight: lod.pixelHeight,
      resizeQuality: "high"
    });
  } finally {
    source.close();
  }
}

async function downloadBitmapSource(url: string, signal: AbortSignal) {
  const transportFailure = (error: unknown): never => {
    if (signal.aborted) throw error;
    throw new TextureTransportError(error instanceof Error ? error.message : "缩略图网络请求失败");
  };
  // Bound transport through the last response byte; decoding owns no network slot timer.
  return requestWithDeadline(async (requestSignal) => {
    const response = await fetch(url, {
      credentials: "omit",
      mode: "cors",
      signal: requestSignal
    }).catch(transportFailure);
    if (!response.ok) {
      throw new Error(`缩略图加载失败：${response.status} ${response.statusText}`);
    }
    return response.blob().catch(transportFailure);
  }, signal);
}

async function bitmapTexture(
  blob: Blob,
  lod: ShowPixiTextureLod,
  generateMipmaps: boolean,
  signal: AbortSignal
) {
  if (signal.aborted) throw signal.reason;
  let bitmap: ImageBitmap;
  try {
    bitmap = await resizedBitmap(blob, normalizedLod(lod));
  } catch {
    const source = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = lod.pixelWidth;
    canvas.height = lod.pixelHeight;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      source.close();
      throw new Error("无法创建缩略图 LOD 解码画布");
    }
    const crop = coverSourceRectangle(
      source.width,
      source.height,
      lod.pixelHeight / lod.pixelWidth
    );
    context.drawImage(
      source,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      lod.pixelWidth,
      lod.pixelHeight
    );
    source.close();
    bitmap = await createImageBitmap(canvas);
  }
  if (signal.aborted) {
    bitmap.close();
    throw signal.reason;
  }
  const source = new ImageSource({
    resource: bitmap,
    autoGenerateMipmaps: generateMipmaps,
    scaleMode: "linear"
  });
  return {
    bitmap,
    texture: new Texture({ source })
  };
}

export class ShowPixiTextureCache {
  readonly #sources = new Map<string, Blob>();
  readonly #sourceRequests = new Map<string, Promise<Blob>>();
  readonly #blockedOrigins = new Set<string>();
  readonly #entries = new Map<string, TextureEntry>();
  readonly #failedUrls = new Map<string, boolean>();
  readonly #availabilityListeners = new Map<() => void, { url: string; revision: number }>();
  readonly #originTransportFailures = new Map<string, number>();
  // A card that shows only its placeholder needs any texture before cards
  // that already show one need another size, so its loads go first. Each
  // queue keeps request order.
  readonly #placeholderQueue = new Set<TextureEntry>();
  readonly #replacementQueue = new Set<TextureEntry>();
  readonly #options: ShowPixiTextureCacheOptions;
  readonly #maximumFailedUrls: number;
  // Prefetched downloads, like loading leases, end only with the whole cache.
  readonly #prefetchController = new AbortController();
  #prefetchRequest: readonly string[] = [];
  #prefetchUrls: string[] = [];
  // Downloaded once per list, even when the bytes could not be kept.
  readonly #prefetched = new Set<string>();
  #destroyed = false;
  #inFlight = 0;
  #prefetchInFlight = 0;
  #reservedPixels = 0;
  #rejected = 0;
  #failures = 0;
  #evictions = 0;
  #availabilityScheduled = false;
  #availabilityRevision = 0;
  #sourceBytes = 0;
  #sourceHits = 0;
  #transportRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #transportRetryDelayMs = transportRetryInitialMs;

  constructor(options: ShowPixiTextureCacheOptions) {
    this.#options = {
      maximumEntries: Math.max(1, Math.floor(options.maximumEntries)),
      maximumPixels: Math.max(1, Math.floor(options.maximumPixels)),
      maximumInFlight: Math.max(1, Math.floor(options.maximumInFlight)),
      maximumUnreferenced: Math.max(0, Math.floor(options.maximumUnreferenced)),
      maximumSourceBytes: Math.max(0, Math.floor(options.maximumSourceBytes)),
      generateMipmaps: options.generateMipmaps
    };
    // Failed URL tombstones stay bounded: at least 1,024 entries keep the cards
    // currently cycling on screen from re-requesting a broken CDN/CORS URL,
    // while older records fall back to the per-origin transport pause.
    this.#maximumFailedUrls = Math.max(1_024, this.#options.maximumEntries);
  }

  /** placeholderShown: the requesting card shows no texture yet, so this load goes first. */
  acquire(
    url: string,
    requestedLod: ShowPixiTextureLod,
    listener: TextureListener,
    placeholderShown = false
  ): ShowPixiTextureLease {
    if (this.#destroyed || !url) {
      return this.#reject(listener, false);
    }
    url = this.#resourceUrl(url);
    const lod = normalizedLod(requestedLod);
    const key = `${url}\n${lod.pixelWidth}x${lod.pixelHeight}`;
    let entry = this.#entries.get(key);
    if (!entry) {
      if (this.#isBlocked(url)) {
        if (this.#failedUrls.has(url)) this.#touchFailedUrl(url);
        return this.#reject(listener, true);
      }
      const reservation = Math.min(
        this.#options.maximumPixels,
        mipmappedPixels(
          lod.pixelWidth * lod.pixelHeight,
          this.#options.generateMipmaps
        )
      );
      this.#evictFor(reservation);
      if (
        this.#entries.size >= this.#options.maximumEntries ||
        this.#reservedPixels + reservation > this.#options.maximumPixels
      ) {
        this.#rejected += 1;
        // Capacity pressure can clear as off-screen cards release leases, so
        // this case remains retryable without issuing a network request.
        return this.#reject(listener, true);
      }
      entry = {
        key,
        url,
        state: "queued",
        texture: null,
        bitmap: null,
        controller: null,
        listeners: new Set(),
        references: 0,
        pixelWidth: lod.pixelWidth,
        pixelHeight: lod.pixelHeight,
        sourceRatio: lod.sourceRatio,
        reservedPixels: reservation,
        touchedAt: performance.now()
      };
      this.#entries.set(key, entry);
      this.#reservedPixels += reservation;
    }
    if (entry.state === "queued") {
      if (placeholderShown) {
        // A queued replacement that a blank card now also waits for moves up.
        this.#replacementQueue.delete(entry);
        this.#placeholderQueue.add(entry);
      } else if (!this.#placeholderQueue.has(entry)) {
        this.#replacementQueue.add(entry);
      }
    }
    entry.references += 1;
    entry.touchedAt = performance.now();
    if (entry.state === "ready") {
      const texture = entry.texture;
      queueMicrotask(() => listener(texture, false, this.#availabilityRevision));
    } else {
      entry.listeners.add(listener);
    }
    this.#pump();
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        entry?.listeners.delete(listener);
        if (entry) {
          entry.references = Math.max(0, entry.references - 1);
          entry.touchedAt = performance.now();
        }
        this.#trimUnreferenced();
        if (entry?.references === 0) this.#notifyAvailable();
      }
    };
  }

  #reject(listener: TextureListener, retryable: boolean): ShowPixiTextureLease {
    const revision = this.#availabilityRevision;
    queueMicrotask(() => listener(null, retryable, revision));
    return { release: () => undefined };
  }

  whenAvailable(url: string, revision: number, listener: () => void) {
    if (this.#destroyed) return () => undefined;
    this.#availabilityListeners.set(listener, { url: this.#resourceUrl(url), revision });
    // Registration can follow a coalesced notification. Replay only a real
    // change since rejection; scheduling itself must not advance the revision.
    if (revision !== this.#availabilityRevision) this.#scheduleAvailable();
    return () => {
      this.#availabilityListeners.delete(listener);
    };
  }

  fitResidentLods(
    requests: readonly { url: string; lod: ShowPixiTextureLod }[],
    retained: readonly { url: string; lod: ShowPixiTextureLod }[] = []
  ): ShowPixiTextureLod[] {
    const urls = requests.map(({ url }) => this.#resourceUrl(url));
    const lods = requests.map(({ lod }) => normalizedLod(lod));
    // Retained leases keep their current LOD; only the requested set shrinks.
    // A texture also present in the requested set is counted once, there.
    const requestedKeys = new Set(
      requests.map(({ url, lod }) => {
        const normalized = normalizedLod(lod);
        return `${this.#resourceUrl(url)}\n${normalized.pixelWidth}x${normalized.pixelHeight}`;
      })
    );
    const retainedPixels = new Map<string, number>();
    for (const { url, lod } of retained) {
      const normalized = normalizedLod(lod);
      const key = `${this.#resourceUrl(url)}\n${normalized.pixelWidth}x${normalized.pixelHeight}`;
      if (requestedKeys.has(key)) continue;
      retainedPixels.set(
        key,
        mipmappedPixels(
          normalized.pixelWidth * normalized.pixelHeight,
          this.#options.generateMipmaps
        )
      );
    }
    // Reserve space for old/new LODs to overlap while cards replace leases.
    // Waiting for capacity cannot resolve when the resident set itself is too
    // large: even a successful detail image load cannot free a referenced LOD.
    // Retained leases never squeeze the requested set below half the budget.
    const budget = Math.max(
      this.#options.maximumPixels * 0.4,
      this.#options.maximumPixels * 0.8
        - [...retainedPixels.values()].reduce((sum, pixels) => sum + pixels, 0)
    );
    for (;;) {
      const unique = new Map<string, number>();
      for (let index = 0; index < lods.length; index += 1) {
        const lod = lods[index]!;
        unique.set(
          `${urls[index]}\n${lod.pixelWidth}x${lod.pixelHeight}`,
          mipmappedPixels(
            lod.pixelWidth * lod.pixelHeight,
            this.#options.generateMipmaps
          )
        );
      }
      if ([...unique.values()].reduce((sum, pixels) => sum + pixels, 0) <= budget) {
        return lods;
      }
      let changed = false;
      for (const lod of lods) {
        if (lod.pixelWidth === 1 && lod.pixelHeight === 1) continue;
        lod.pixelWidth = Math.max(1, Math.round(lod.pixelWidth / 2));
        lod.pixelHeight = Math.max(1, Math.round(lod.pixelHeight / 2));
        changed = true;
      }
      if (!changed) return lods;
    }
  }

  /** Bytes kept for compressed images, set when the cache is created. */
  get maximumSourceBytes() {
    return this.#options.maximumSourceBytes;
  }

  /**
   * Download the compressed bytes of the images a scene expects to show next,
   * most urgent first, without decoding them: a card created for one of them
   * later decodes from memory instead of waiting for the network. Each call
   * replaces the list. A download starts only in a slot no texture load is
   * using or waiting for; one already started is not cancelled, since a
   * texture load may share it, so a burst of texture loads can briefly run
   * beside up to as many prefetches. Nothing is decoded, so the GPU budget is
   * unaffected; the most urgent listed bytes, up to half of the byte budget,
   * are evicted last, and prefetching pauses once they fill it.
   */
  prefetchSources(urls: readonly string[]) {
    if (this.#destroyed) return;
    if (
      urls.length === this.#prefetchRequest.length &&
      urls.every((url, index) => url === this.#prefetchRequest[index])
    )
      return;
    this.#prefetchRequest = [...urls];
    this.#prefetchUrls = [...new Set(urls.map((url) => this.#resourceUrl(url)))];
    this.#prefetched.clear();
    this.#pumpPrefetch();
  }

  resumeTransportRequests() {
    if (this.#destroyed) return;
    if (this.#transportRetryTimer !== null) clearTimeout(this.#transportRetryTimer);
    this.#transportRetryTimer = null;
    this.#blockedOrigins.clear();
    this.#originTransportFailures.clear();
    for (const [url, transportFailure] of this.#failedUrls) {
      if (transportFailure) this.#failedUrls.delete(url);
    }
    this.#notifyAvailable();
  }

  retryFailedUrl(url: string) {
    if (this.#destroyed || !url) return;
    url = this.#resourceUrl(url);
    const origin = this.#origin(url);
    if (
      !this.#failedUrls.has(url) &&
      !(
        this.#blockedOrigins.has(origin) &&
        [...this.#availabilityListeners.values()].some((wait) => wait.url === url)
      )
    )
      return;
    this.#failedUrls.delete(url);
    // A real image load proves this origin is reachable again. Keep other
    // failed URL records, but allow requests held only by the origin pause.
    this.#blockedOrigins.delete(origin);
    this.#originTransportFailures.delete(origin);
    this.#notifyAvailable();
  }

  stats(): ShowPixiTextureStats {
    let ready = 0;
    let referenced = 0;
    let mipmapped = 0;
    let lod128 = 0;
    let lod256 = 0;
    let lod512 = 0;
    for (const entry of this.#entries.values()) {
      if (entry.state === "ready") ready += 1;
      if (entry.texture?.source.autoGenerateMipmaps) mipmapped += 1;
      if (entry.references > 0) referenced += 1;
      if (entry.pixelWidth <= 128) lod128 += 1;
      else if (entry.pixelWidth <= 256) lod256 += 1;
      else lod512 += 1;
    }
    return {
      entries: this.#entries.size,
      ready,
      queued: this.#placeholderQueue.size + this.#replacementQueue.size,
      inFlight: this.#inFlight,
      referenced,
      reservedPixels: this.#reservedPixels,
      mipmapped,
      lod128,
      lod256,
      lod512,
      rejected: this.#rejected,
      failures: this.#failures,
      evictions: this.#evictions,
      sourceEntries: this.#sources.size,
      sourceBytes: this.#sourceBytes,
      sourceHits: this.#sourceHits
    };
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#prefetchController.abort(new DOMException("Pixi 纹理缓存已卸载", "AbortError"));
    this.#prefetchRequest = [];
    this.#prefetchUrls = [];
    this.#prefetched.clear();
    if (this.#transportRetryTimer !== null) clearTimeout(this.#transportRetryTimer);
    this.#transportRetryTimer = null;
    this.#placeholderQueue.clear();
    this.#replacementQueue.clear();
    for (const entry of this.#entries.values()) {
      entry.controller?.abort(new DOMException("Pixi 纹理缓存已卸载", "AbortError"));
      entry.listeners.clear();
      if (entry.state === "ready") this.#unload(entry);
    }
    this.#entries.clear();
    this.#sources.clear();
    this.#sourceRequests.clear();
    this.#sourceBytes = 0;
    this.#blockedOrigins.clear();
    this.#failedUrls.clear();
    this.#originTransportFailures.clear();
    this.#availabilityListeners.clear();
    this.#reservedPixels = 0;
  }

  #evictFor(requiredPixels: number) {
    const requiresEntry = requiredPixels > 0 ? 1 : 0;
    while (
      this.#entries.size + requiresEntry > this.#options.maximumEntries ||
      this.#reservedPixels + requiredPixels > this.#options.maximumPixels
    ) {
      const candidate = [...this.#entries.values()]
        .filter((entry) => entry.references === 0
          && entry.state !== "loading")
        .sort((left, right) => left.touchedAt - right.touchedAt)[0];
      if (!candidate) return;
      this.#evict(candidate);
    }
  }

  #pump() {
    while (!this.#destroyed
      && this.#inFlight < this.#options.maximumInFlight
      && (this.#placeholderQueue.size || this.#replacementQueue.size)) {
      const queue = this.#placeholderQueue.size ? this.#placeholderQueue : this.#replacementQueue;
      const entry = queue.values().next().value!;
      queue.delete(entry);
      if (this.#isBlocked(entry.url)) {
        this.#discardFailedEntry(entry, { countFailure: false });
        continue;
      }
      if (entry.references === 0) {
        this.#entries.delete(entry.key);
        this.#reservedPixels -= entry.reservedPixels;
        continue;
      }
      entry.state = "loading";
      entry.controller = new AbortController();
      this.#inFlight += 1;
      const signal = entry.controller.signal;
      void this.#readSource(entry.url, signal)
        .then((blob) => bitmapTexture(blob, entry, this.#options.generateMipmaps, signal))
        .then(({ bitmap, texture }) => {
          if (this.#destroyed || this.#entries.get(entry.key) !== entry) {
            bitmap.close();
            texture.destroy(true);
            return;
          }
          const actualPixels = mipmappedPixels(
            texture.width * texture.height,
            this.#options.generateMipmaps
          );
          const projected = this.#reservedPixels - entry.reservedPixels + actualPixels;
          if (projected > this.#options.maximumPixels) {
            bitmap.close();
            texture.destroy(true);
            this.#discardFailedEntry(entry);
            return;
          }
          this.#reservedPixels = projected;
          entry.reservedPixels = actualPixels;
          entry.bitmap = bitmap;
          entry.texture = texture;
          entry.state = "ready";
          entry.touchedAt = performance.now();
          for (const listener of entry.listeners)
            listener(texture, false, this.#availabilityRevision);
          entry.listeners.clear();
          // A loading entry could lose its last reference before decoding ends.
          // It only becomes evictable now, even when the idle LRU keeps it warm.
          if (entry.references === 0) this.#notifyAvailable();
        })
        .catch((error: unknown) => {
          if (this.#destroyed || this.#entries.get(entry.key) !== entry) return;
          const transportFailure = error instanceof TextureTransportError;
          this.#discardFailedEntry(entry, { blockUrl: true, transportFailure });
        })
        .finally(() => {
          entry.controller = null;
          this.#inFlight = Math.max(0, this.#inFlight - 1);
          this.#evictFor(0);
          this.#trimUnreferenced();
          this.#pump();
          this.#pumpPrefetch();
        });
    }
  }

  #pumpPrefetch() {
    // Downloading stops at the end of the kept prefix rather than dropping
    // some bytes to fetch others, which would fetch them again as the list
    // reorders.
    for (const { url, cached } of this.#keptPrefix()) {
      if (
        this.#destroyed ||
        this.#placeholderQueue.size ||
        this.#replacementQueue.size ||
        this.#inFlight + this.#prefetchInFlight >= this.#options.maximumInFlight
      )
        return;
      if (
        cached ||
        this.#prefetched.has(url) ||
        this.#sourceRequests.has(url) ||
        this.#isBlocked(url)
      )
        continue;
      this.#prefetched.add(url);
      this.#prefetchInFlight += 1;
      void this.#readSource(url, this.#prefetchController.signal)
        // A failed download is remembered as a texture load's would be, so the
        // list does not retry it and the card waits for the same recovery.
        .catch((error: unknown) => {
          if (!this.#destroyed) this.#rememberFailedUrl(url, error instanceof TextureTransportError);
        })
        .finally(() => {
          this.#prefetchInFlight -= 1;
          this.#pumpPrefetch();
        });
    }
  }

  #readSource(url: string, signal: AbortSignal): Promise<Blob> {
    const cached = this.#sources.get(url);
    if (cached) {
      this.#sources.delete(url);
      this.#sources.set(url, cached);
      this.#sourceHits += 1;
      return Promise.resolve(cached);
    }
    const pending = this.#sourceRequests.get(url);
    if (pending) {
      this.#sourceHits += 1;
      return pending;
    }
    // Loading leases live through decoding; their signals are aborted only
    // when this cache is destroyed, so all LODs can share the same download.
    const request = downloadBitmapSource(url, signal)
      .then((blob) => {
        if (!this.#destroyed && blob.size <= this.#options.maximumSourceBytes) {
          while (this.#sources.size >= this.#options.maximumEntries
            || this.#sourceBytes + blob.size > this.#options.maximumSourceBytes) {
            const oldest = this.#evictableSource();
            if (oldest === undefined) break;
            this.#forgetSource(oldest);
          }
          this.#sources.set(url, blob);
          this.#sourceBytes += blob.size;
        }
        // A completed download shows the origin is reachable again.
        if (!this.#destroyed) {
          this.#originTransportFailures.delete(this.#origin(url));
          this.#transportRetryDelayMs = transportRetryInitialMs;
        }
        return blob;
      })
      .catch((error: unknown) => {
        if (!this.#destroyed && error instanceof TextureTransportError) {
          this.#recordTransportFailure(url);
        }
        throw error;
      })
      .finally(() => this.#sourceRequests.delete(url));
    this.#sourceRequests.set(url, request);
    return request;
  }

  /**
   * The listed URLs, most urgent first, up to the one at which their
   * downloaded bytes fill half of the byte budget: the kept prefix.
   */
  *#keptPrefix() {
    let keptBytes = 0;
    for (const url of this.#prefetchUrls) {
      if (keptBytes >= this.#options.maximumSourceBytes / 2) return;
      const cached = this.#sources.get(url);
      if (cached) keptBytes += cached.size;
      yield { url, cached };
    }
  }

  /**
   * The least recently used bytes outside the kept prefix of the list, else
   * the least urgent kept ones.
   */
  #evictableSource() {
    const kept = [...this.#keptPrefix()].flatMap(({ url, cached }) => (cached ? [url] : []));
    const keptSet = new Set(kept);
    for (const url of this.#sources.keys()) {
      if (!keptSet.has(url)) return url;
    }
    return kept.at(-1);
  }

  #forgetSource(url: string) {
    const blob = this.#sources.get(url);
    if (!blob) return;
    this.#sourceBytes -= blob.size;
    this.#sources.delete(url);
  }

  #trimUnreferenced() {
    while (true) {
      const candidates = [...this.#entries.values()]
        .filter((entry) => entry.references === 0
          && entry.state !== "loading")
        .sort((left, right) => left.touchedAt - right.touchedAt);
      if (
        candidates.length <= this.#options.maximumUnreferenced &&
        this.#reservedPixels <= this.#options.maximumPixels * 0.8
      )
        return;
      const candidate = candidates[0];
      if (!candidate) return;
      this.#evict(candidate);
    }
  }

  #evict(entry: TextureEntry) {
    // FIFO Set supports immediate removal even while all download slots hang.
    this.#placeholderQueue.delete(entry);
    this.#replacementQueue.delete(entry);
    this.#entries.delete(entry.key);
    this.#reservedPixels -= entry.reservedPixels;
    entry.listeners.clear();
    this.#evictions += 1;
    if (entry.state === "ready") this.#unload(entry);
    this.#notifyAvailable();
  }

  #unload(entry: TextureEntry) {
    entry.bitmap?.close();
    entry.bitmap = null;
    entry.texture?.destroy(true);
    entry.texture = null;
  }

  #discardFailedEntry(
    entry: TextureEntry,
    {
      blockUrl = false,
      countFailure = true,
      transportFailure = false
    }: {
      blockUrl?: boolean;
      countFailure?: boolean;
      transportFailure?: boolean;
    } = {}
  ) {
    if (countFailure) this.#failures += 1;
    if (blockUrl) {
      this.#forgetSource(entry.url);
      this.#rememberFailedUrl(entry.url, transportFailure);
    }
    if (this.#entries.get(entry.key) === entry) {
      this.#entries.delete(entry.key);
      this.#reservedPixels = Math.max(
        0,
        this.#reservedPixels - entry.reservedPixels
      );
      entry.reservedPixels = 0;
    }
    const revision = this.#availabilityRevision;
    for (const listener of entry.listeners) listener(null, true, revision);
    entry.listeners.clear();
    this.#notifyAvailable();
  }

  #rememberFailedUrl(url: string, transportFailure: boolean) {
    // Sizes and prefetches share one download, so a failure counts once per
    // address until a retry clears it.
    if (!this.#failedUrls.has(url)) countImageLoadFailure();
    this.#failedUrls.delete(url);
    this.#failedUrls.set(url, transportFailure);
    while (this.#failedUrls.size > this.#maximumFailedUrls) {
      const oldest = this.#failedUrls.keys().next().value;
      if (oldest === undefined) break;
      this.#failedUrls.delete(oldest);
    }
  }

  #touchFailedUrl(url: string) {
    const transportFailure = this.#failedUrls.get(url) ?? false;
    this.#failedUrls.delete(url);
    this.#failedUrls.set(url, transportFailure);
  }

  #notifyAvailable() {
    if (this.#destroyed) return;
    this.#availabilityRevision += 1;
    this.#scheduleAvailable();
  }

  #scheduleAvailable() {
    if (this.#destroyed || this.#availabilityScheduled) return;
    this.#availabilityScheduled = true;
    queueMicrotask(() => {
      this.#availabilityScheduled = false;
      if (this.#destroyed) return;
      // A card owns at most one cancellable wait. Release, transport recovery
      // and online events wake waiters once; a waiting card never polls the
      // network or ticker itself.
      for (const [listener, wait] of [...this.#availabilityListeners]) {
        if (
          this.#availabilityListeners.get(listener) !== wait ||
          wait.revision === this.#availabilityRevision ||
          this.#isBlocked(wait.url)
        )
          continue;
        this.#availabilityListeners.delete(listener);
        listener();
      }
      // After the woken cards queued their loads, which go first.
      this.#pumpPrefetch();
    });
  }

  #isBlocked(url: string) {
    // Downloaded bytes need no network: a paused origin holds back only the
    // URLs still to be downloaded. Failed URLs keep no bytes.
    return this.#failedUrls.has(url)
      || (this.#blockedOrigins.has(this.#origin(url))
        && !this.#sources.has(url)
        && !this.#sourceRequests.has(url));
  }

  #recordTransportFailure(url: string) {
    this.#scheduleTransportRetry();
    const origin = this.#origin(url);
    const failures = (this.#originTransportFailures.get(origin) ?? 0) + 1;
    if (failures < 3) {
      this.#originTransportFailures.set(origin, failures);
      return;
    }
    this.#originTransportFailures.delete(origin);
    this.#blockedOrigins.delete(origin);
    this.#blockedOrigins.add(origin);
    while (this.#blockedOrigins.size > 32) {
      const oldest = this.#blockedOrigins.keys().next().value;
      if (oldest === undefined) break;
      this.#blockedOrigins.delete(oldest);
    }
  }

  /**
   * Transport failures while the browser stays online (a reset connection,
   * a timeout) bring no online event, and paused playback may never resume:
   * the cards that were loading at that moment would keep their placeholders
   * until they turned away. One timer lifts the pause instead, so a
   * continuing outage costs one round of requests per delay rather than
   * retries on every frame.
   */
  #scheduleTransportRetry() {
    if (this.#transportRetryTimer !== null) return;
    const delayMs = this.#transportRetryDelayMs;
    this.#transportRetryDelayMs = Math.min(transportRetryMaximumMs, delayMs * 2);
    this.#transportRetryTimer = setTimeout(() => {
      this.#transportRetryTimer = null;
      this.resumeTransportRequests();
    }, delayMs);
  }

  #resourceUrl(url: string) {
    try {
      // Match native img.currentSrc (host casing, default ports and escapes).
      // An invalid URL still follows the normal failed-request path.
      return new URL(url, window.location.href).href;
    } catch {
      return url;
    }
  }

  #origin(url: string) {
    try {
      return new URL(url, window.location.href).origin;
    } catch {
      return url;
    }
  }
}
