// Farm invite links: share your farm as a link, and open a friend's link as a
// visit. The farm travels inside the link (after the #, so it never reaches a
// server), so links work on the browser-only build with no accounts at all.

import { decodeFarm, encodeFarm, snapshotFarm, type FarmSnapshot } from '@farm/shared';
import { LOCAL } from './api';
import { addPal } from './local';
import type { Store } from './store';
import { openModal, toast } from './ui/dom';
import { h, timeAgo } from './util';
import { tr } from './i18n';

const PREFIX = '#farm=';

export async function inviteLink(store: Store): Promise<string> {
  const code = await encodeFarm(snapshotFarm(store.state, store.username, store.now()));
  return `${location.origin}${location.pathname}${PREFIX}${code}`;
}

/** The farm in the address bar's link, if any. The link is tidied away so a reload doesn't reopen it. */
export async function readInvite(hash = location.hash): Promise<FarmSnapshot | null> {
  if (!hash.startsWith(PREFIX)) return null;
  const code = hash.slice(PREFIX.length);
  if (hash === location.hash) history.replaceState(null, '', location.pathname + location.search);
  const snap = await decodeFarm(code);
  if (!snap) toast(tr('Ссылка повреждена. Попросите друга отправить новую.', "That farm link didn't come through in one piece. Ask for a fresh one!"), 'error');
  return snap;
}

/** Take the player to a friend's farm from a link. */
export async function openInvite(store: Store, snap: FarmSnapshot): Promise<void> {
  const name = LOCAL ? addPal(snap) : null;
  if (name) {
    await store.refreshSocial();
    await store.startVisit(name);
  } else await store.viewSnapshot(snap);
  if (!store.isVisiting) return;
  const who = snap.by.replace('_', ' ');
  toast(
    name
      ? tr(`Вы на ферме «${snap.name}»! ${who} теперь в списке соседей.`, `Welcome to ${snap.name}! ${who} is in your Neighbors now.`)
      : tr(`Ферма «${snap.name}»: так она выглядела ${timeAgo(snap.at, store.now())}.`, `This is how ${snap.name} looked ${timeAgo(snap.at, store.now())}.`),
    'good',
  );
}

/** Share this farm: the share sheet on phones, the clipboard elsewhere, or a box to copy from. */
export async function shareInvite(store: Store): Promise<void> {
  const url = await inviteLink(store);
  const text = tr(`Загляни на мою ферму «${store.state.name}»! 🌻`, `Come visit ${store.state.name} in Meadowbrook Farm! 🌻`);
  const touch = document.body.classList.contains('touch');
  if (touch && navigator.share) {
    try {
      await navigator.share({ title: store.state.name, text, url });
      return;
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(`${text} ${url}`);
    toast(tr('🔗 Ссылка скопирована. Отправьте её другу.', '🔗 Invite link copied! Send it to a friend.'), 'good');
    return;
  } catch {
    /* no clipboard: show the link instead */
  }
  const m = openModal(tr('Пригласить друга', 'Invite a friend'), { narrow: true });
  const field = h('textarea', { class: 'field invite-field', readonly: true, rows: 4 }, url);
  m.body.append(h('p', { class: 'muted small' }, tr('Скопируйте ссылку и отправьте её другу.', 'Copy this link and send it to a friend.')), field);
  field.select();
}
