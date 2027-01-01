/** Encode path delimiters inside slot names so every tree node maps to a unique nodePath. */
export function encodeSlotName(slotName: string): string {
  return slotName
    .replace(/%/g, '%25')
    .replace(/\//g, '%2F')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

/** Build the canonical nodePath for a slot or one of its indexed children. */
export function slotNodePath(parentPath: string, slotName: string, index?: number): string {
  const base = `${parentPath}/slots.${encodeSlotName(slotName)}`;
  return index === undefined ? base : `${base}[${index}]`;
}
