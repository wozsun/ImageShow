export type ImageElementSource = {
  src: string;
  loading?: "eager" | "lazy";
};

function imageAbortError() {
  const error = new Error("Image load cancelled");
  error.name = "AbortError";
  return error;
}

export function clearImageElement(element: HTMLImageElement) {
  element.onload = null;
  element.onerror = null;
  element.removeAttribute("src");
}

/**
 * Loads and decodes a source on the final DOM image node.
 *
 * Listeners are installed before setting src. Abort synchronously
 * removes the listeners and source.
 */
export function loadImageElement(
  element: HTMLImageElement,
  source: ImageElementSource,
  signal: AbortSignal
) {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let decodeStarted = false;

    const removeListeners = () => {
      element.removeEventListener("load", onLoad);
      element.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
      element.onload = null;
      element.onerror = null;
    };
    const finish = (outcome: "resolve" | "reject", error?: unknown) => {
      if (settled) return;
      settled = true;
      removeListeners();
      if (outcome === "resolve") resolve();
      else reject(error);
    };
    const decodeLoadedImage = () => {
      if (decodeStarted || settled) return;
      decodeStarted = true;
      void element.decode().then(
        () => finish("resolve"),
        () => {
          if (signal.aborted) {
            finish("reject", signal.reason ?? imageAbortError());
            return;
          }
          // A decode rejection does not necessarily mean the already loaded
          // image is undisplayable. Keep the image and release the slot.
          finish("resolve");
        }
      );
    };
    function onLoad() {
      decodeLoadedImage();
    }
    function onError() {
      clearImageElement(element);
      finish("reject", new Error(`Image failed to load: ${source.src}`));
    }
    function onAbort() {
      removeListeners();
      clearImageElement(element);
      finish("reject", signal.reason ?? imageAbortError());
    }

    clearImageElement(element);
    if (signal.aborted) {
      finish("reject", signal.reason ?? imageAbortError());
      return;
    }
    element.loading = source.loading ?? "eager";
    element.decoding = "async";
    element.referrerPolicy = "no-referrer";
    element.addEventListener("load", onLoad);
    element.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    element.setAttribute("src", source.src);

    // Cached resources can already be complete before some DOM shims dispatch
    // a load event. The microtask keeps the listener-first ordering intact.
    queueMicrotask(() => {
      if (!settled
        && element.complete
        && element.naturalWidth > 0) {
        decodeLoadedImage();
      }
    });
  });
}
