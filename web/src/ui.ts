const tooltip = () => document.getElementById('tooltip') as HTMLElement;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

let shown: { anchor: Element; lines: string[] } | null = null;

/** Tooltip next to an element; first line is the title. */
export function showTooltip(anchor: Element, lines: string[]): void {
  shown = { anchor, lines };
  const tip = tooltip();
  tip.innerHTML = lines.map((l, i) => (i === 0 ? `<strong>${escapeHtml(l)}</strong>` : `<span>${escapeHtml(l)}</span><br>`)).join('');
  tip.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.top - h - 8;
  if (top < 8) top = r.bottom + 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

export function hideTooltip(): void {
  shown = null;
  tooltip().hidden = true;
}

/** Keep an open tooltip attached to its element when the page scrolls (keyboard focus can scroll). */
export function followTooltip(): void {
  if (!shown) return;
  const r = shown.anchor.getBoundingClientRect();
  // off screen: hide but remember it, so it comes back when a (smooth) scroll brings the cell into view
  if (r.bottom < 0 || r.top > window.innerHeight) tooltip().hidden = true;
  else showTooltip(shown.anchor, shown.lines);
}

export function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

export function setStatus(id: string, text: string, kind: 'info' | 'warn' | 'danger' = 'info'): void {
  const el = $(id);
  el.textContent = text;
  if (el.classList.contains('banner')) el.className = `banner ${kind}`;
}
