/**
 * Images kept decoded for the whole visit. An <img> with the same URL later reuses the document's copy
 * (the HTML "list of available images"), so a dialog opens with its art already drawn: no request, no
 * revalidation of the no-cache public files, no decode.
 */
const kept = new Map<string, HTMLImageElement>();

/** Downloads and decodes `urls` once the page is idle; each URL only once per visit. */
export function preloadImages(urls: readonly string[]): void {
  const start = () => {
    for (const url of urls) {
      if (kept.has(url)) continue;
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      kept.set(url, img);
      // Decoding ahead is a bonus: a failure only means the dialog loads it as before.
      img.decode().catch(() => undefined);
    }
  };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 3000 });
  else setTimeout(start, 1000);
}
