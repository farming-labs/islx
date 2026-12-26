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
