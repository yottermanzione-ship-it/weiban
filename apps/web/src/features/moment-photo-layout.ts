import type { MomentsPost } from '@weiban/contracts';

export function photoRows(images: Readonly<MomentsPost['images']>) {
  const cells = images.map(({ width, height, mediaId }, index) => ({
    mediaId,
    index,
    // Bound only the shape of a tile. object-fit:contain keeps even panoramas intact.
    ratio: width && height ? Math.max(0.45, Math.min(2.8, width / height)) : 1,
  }));
  const rows: (typeof cells)[] = [];
  let at = 0;
  while (at < cells.length) {
    const rest = cells.length - at;
    // Two photographs get the entire width. Avoid a lone cell after a group of three.
    const count = rest <= 2 ? rest : rest === 4 ? 2 : 3;
    const next = cells.slice(at, at + count);
    // Give a wide view enough space next to a portrait, preserving source order.
    const span = next.length === 3 && next.some((c) => c.ratio >= 1.65) ? 2 : count;
    rows.push(cells.slice(at, at + span));
    at += span;
  }
  return rows;
}
