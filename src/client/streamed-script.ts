/**
 * Whether a script's JSON has arrived. While the document streams, the parser adds a script
 * before its text, and the text in pieces, wherever the response is split: read then, an
 * island's props are empty or cut short, and a promise looks rejected. The nodes that follow,
 * and the end of the document, tell the observers to look again.
 */
export function hasArrived(script: Element): boolean {
  if (script.ownerDocument.readyState !== "loading" || script.nextSibling) return true;
  try {
    JSON.parse(script.textContent || "");
    return true;
  } catch {
    return false;
  }
}

/**
 * React streams Suspense content that resolves late into a hidden element with an `S:n` id, then
 * moves it into place. Its islands hydrate once moved, not while staged. The element is a `<div>`,
 * or what the content needs around it: `<table hidden><tbody id="S:0">`, `<svg aria-hidden>`.
 */
export const STREAM_STAGING =
  ':is(div, table)[hidden][id^="S:"], table[hidden] [id^="S:"], :is(svg, math)[aria-hidden][id^="S:"]';

/** What React writes at the start of a boundary whose content still streams. */
export const PENDING_BOUNDARY = "$?";

/** Whether the page still streams, or React has yet to put content that arrived into place. */
export function isStreaming(document: Document): boolean {
  return document.readyState === "loading" || document.querySelector(STREAM_STAGING) !== null;
}

/** Whether `root` holds a boundary whose content still streams, or waits for React to show it. */
export function hasPendingContent(root: ParentNode): boolean {
  const node = root as Node;
  const document = node.nodeType === 9 ? (node as Document) : node.ownerDocument!;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_COMMENT);
  for (let comment = walker.nextNode(); comment; comment = walker.nextNode()) {
    const { data } = comment as Comment;
    if (data === PENDING_BOUNDARY || data === "$~") return true;
  }
  return false;
}

/** Resolves once `arrived()`, or once the page that `root` is in has no more to stream. */
export function whenStreamed(root: ParentNode, arrived: () => boolean): Promise<void> {
  const node = root as Node;
  const document = node.nodeType === 9 ? (node as Document) : node.ownerDocument!;
  return new Promise((resolve) => {
    const observer = new MutationObserver(check);
    function check() {
      if (!arrived() && isStreaming(document)) return;
      observer.disconnect();
      document.removeEventListener("DOMContentLoaded", check);
      resolve();
    }
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", check);
    check();
  });
}
