import { HTML_TEMPLATE_ELEMENT, STAND_IN_ATTRIBUTE, STAND_IN_PREFIX } from "../protocol/wire";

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
 * Written out without `:is()`, whose lists the jsdom of some apps' tests cannot parse.
 */
const STAGING = [
  'div[hidden][id^="S:"]',
  'table[hidden][id^="S:"]',
  'table[hidden] [id^="S:"]',
  'svg[aria-hidden][id^="S:"]',
  'math[aria-hidden][id^="S:"]',
];
export const STREAM_STAGING = STAGING.join(", ");

/** Without the stand-ins of places in a template, which stay when their content never comes. */
const ARRIVING = STAGING.map((element) => `${element}:not([id^="${STAND_IN_PREFIX}B:"])`).join(
  ", ",
);

/** What React writes at the start of a boundary whose content still streams. */
export const PENDING_BOUNDARY = "$?";

/** Whether the page still streams, or React has yet to put content that arrived into place. */
export function isStreaming(document: Document): boolean {
  return document.readyState === "loading" || document.querySelector(ARRIVING) !== null;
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

/**
 * Moves the content that React put into stand-ins into the templates in `root`. Returns whether a
 * template there still waits for content.
 */
export function fillTemplates(root: ParentNode): boolean {
  let waits = false;
  for (const template of root.querySelectorAll<HTMLTemplateElement>(
    `${HTML_TEMPLATE_ELEMENT}[name]`,
  )) {
    for (const place of template.content.querySelectorAll('template[id^="B:"]')) {
      const start = place.previousSibling as Comment | null;
      const standIn = template.ownerDocument.getElementById(STAND_IN_PREFIX + place.id);
      // It was in a fallback, whose content came.
      if (!start) continue;
      if (!standIn) {
        // The parser runs the script that makes it next, unless a security policy stops that.
        const script = template.nextElementSibling;
        const stopped = script?.hasAttribute(STAND_IN_ATTRIBUTE) && hasArrived(script);
        const loading = template.ownerDocument.readyState === "loading";
        if (loading && !stopped && start.data === PENDING_BOUNDARY) waits = true;
        continue;
      }
      // The content can have places of its own.
      if (hasPendingContent(standIn)) {
        waits = true;
        continue;
      }
      // The fallback stays for content that failed.
      if ((standIn.firstChild as Comment).data !== "$") continue;
      // It is between the place and the end of the boundary.
      let depth = 0;
      for (let node = place.nextSibling; node; node = place.nextSibling) {
        const data = node.nodeType === 8 ? (node as Comment).data : "";
        if (data === "/$" || data === "/&") {
          if (depth-- === 0) break;
        } else if (/^(?:\$[?~!]?|&)$/.test(data)) depth++;
        node.remove();
      }
      start.data = "$";
      place.replaceWith(...Array.from(standIn.childNodes).slice(1, -1));
      standIn.remove();
    }
  }
  return waits;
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
