import { SLOT_ELEMENT, SLOT_TEMPLATE_ELEMENT } from "../protocol/wire";

// The slots of an island carried over a refresh, found before it left the page it came in.
const capturedSlots = new WeakMap<Element, Map<string, Element>>();

/**
 * Where what follows an island is, in the order to look. First the page the island came in: a
 * refresh reads one before its page is in the document, next to the old page with the same ids.
 * An island that left its page has no other, and what still streams for it arrives in the document.
 */
export function pagesOf(container: Element): ParentNode[] {
  const root = container.getRootNode() as ParentNode & Node;
  const pages = new Set<ParentNode>([container.ownerDocument, globalThis.document]);
  return root === container ? [...pages] : [...new Set([root, ...pages])];
}

/** The elements the server writes after an island. */
const AFTER_ISLAND = new Set(["script", SLOT_TEMPLATE_ELEMENT, SLOT_ELEMENT]);

/** Each slot `container` holds, or that names it from `page`, by name: the first one wins. */
function slotsOf(container: Element, page: ParentNode, name?: string): Map<string, Element> {
  const found = new Map<string, Element>();
  const add = (slot: Element) => {
    const slotName = slot.getAttribute("name");
    if (slotName !== null && !found.has(slotName) && (name === undefined || slotName === name)) {
      found.set(slotName, slot);
    }
    return name !== undefined && found.has(name);
  };
  for (const slot of container.querySelectorAll(SLOT_ELEMENT)) if (add(slot)) return found;
  const id = container.getAttribute("props");
  for (const template of page.querySelectorAll<HTMLTemplateElement>(
    `${SLOT_TEMPLATE_ELEMENT}[for]`,
  )) {
    if (template.getAttribute("for") !== id) continue;
    for (const slot of template.content.querySelectorAll(SLOT_ELEMENT)) if (add(slot)) return found;
  }
  for (const slot of page.querySelectorAll(`${SLOT_ELEMENT}[for]`)) {
    if (slot.getAttribute("for") === id && add(slot)) return found;
  }
  return found;
}

/**
 * A slot's server HTML: inside the island where it placed the slot, or after its props for a slot
 * it had not placed.
 */
export function findSlot(container: Element, name: string): Element | null {
  const captured = capturedSlots.get(container)?.get(name);
  if (captured) return captured;
  // Most follow the island's props: no search through a page with many islands.
  for (
    let node = container.nextElementSibling;
    node && AFTER_ISLAND.has(node.localName);
    node = node.nextElementSibling
  ) {
    if (
      node.localName === SLOT_ELEMENT &&
      node.getAttribute("name") === name &&
      node.getAttribute("for") === container.getAttribute("props")
    ) {
      return node;
    }
  }
  for (const page of pagesOf(container)) {
    const slot = slotsOf(container, page, name).get(name);
    if (slot) return slot;
  }
  return null;
}

/** Finds `container`'s slots now, for an island about to leave the page it came in. */
export function captureSlots(container: Element): void {
  capturedSlots.set(container, slotsOf(container, pagesOf(container)[0]!));
}
