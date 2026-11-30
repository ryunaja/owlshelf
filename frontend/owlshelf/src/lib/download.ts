/**
 * download.ts — hand the user a file from bytes already in memory.
 *
 * One implementation because there are now two download paths that must behave
 * the same: the legacy JSON dump and the encrypted backup. The details that
 * matter and are easy to get wrong per-call-site:
 *
 *  - the object URL is REVOKED, or the whole archive stays in memory until the
 *    tab closes (a 200 MB backup is not a leak, it is a freeze);
 *  - the anchor is not appended to the document, so no layout is touched and a
 *    React render cannot interrupt the click;
 *  - the MIME type is explicit, because a `.json` handed over as
 *    `application/octet-stream` makes some browsers offer "open with…", which
 *    is not a download.
 *
 * Browser-only on purpose: it is called from an onClick, and the Node harness
 * has no `document` to test it with.
 */

export function downloadBytes(
  bytes: Uint8Array | Blob,
  filename: string,
  contentType: string,
): void {
  // A `Uint8Array<ArrayBufferLike>` (what the zip writer returns) is a valid
  // BlobPart at runtime; the DOM lib's generic over `ArrayBuffer` is narrower
  // than the value, not narrower than the data.
  const part: BlobPart = bytes instanceof Blob ? bytes : (bytes as unknown as BlobPart);
  const blob = new Blob([part], { type: contentType });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    // Attached for the click: Chrome downloads a detached anchor, Firefox has
    // historically ignored one, and the fix costs nothing.
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // A tick, not immediately: Safari has been known to cancel a download whose
    // URL is revoked before it starts reading. The archive is already sealed in
    // memory, so one tick of retention is harmless.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

export function downloadText(text: string, filename: string, contentType = "application/json"): void {
  downloadBytes(new TextEncoder().encode(text), filename, contentType);
}
