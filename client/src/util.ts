import { CROPS, DECORATIONS, ITEMS, TREES, ANIMALS, BUILDINGS } from '@farm/shared';
import { itemNames } from './ru';
import { language, tr } from './i18n';

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return tr(`${s} сек.`, `${s}s`);
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? tr(`${m} мин. ${s % 60} сек.`, `${m}m ${s % 60}s`) : tr(`${m} мин.`, `${m}m`);
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? tr(`${h} ч. ${m % 60} мин.`, `${h}h ${m % 60}m`) : tr(`${h} ч.`, `${h}h`);
  const d = Math.floor(h / 24);
  return h % 24 ? tr(`${d} дн. ${h % 24} ч.`, `${d}d ${h % 24}h`) : tr(`${d} дн.`, `${d}d`);
}

export function fmtNum(n: number): string {
  return n.toLocaleString(tr('ru-RU', 'en-US'));
}

export function nameOf(id: string): string {
  return (
    (language === 'ru' ? itemNames[id] : undefined) ??
    ITEMS[id]?.name ??
    DECORATIONS[id]?.name ??
    CROPS[id]?.name ??
    TREES[id]?.name ??
    ANIMALS[id]?.name ??
    BUILDINGS[id]?.name ??
    id
  );
}

export function timeAgo(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return tr('только что', 'just now');
  const relative = new Intl.RelativeTimeFormat(language, { style: 'short' });
  if (s < 3600) return relative.format(-Math.floor(s / 60), 'minute');
  if (s < 86400) return relative.format(-Math.floor(s / 3600), 'hour');
  return relative.format(-Math.floor(s / 86400), 'day');
}

/** Tiny hyperscript helper for building DOM UI. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> | null = null,
  ...children: (Node | string | number | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      } else if (k === 'class') {
        el.className = String(v);
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (k in el && typeof v !== 'string') {
        (el as unknown as Record<string, unknown>)[k] = v;
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}
