import { tr } from '../i18n';
import { CAN_SIZE, CROPS, EVENTS, EVENT_FEATURE_LIST, charmStars, farmCharm, needsAttention, waterLevel, xpForLevel } from '@farm/shared';
import { artURL, hasArt, iconURL } from '../art';
import { bus } from '../bus';
import type { Store } from '../store';
import { setTool, tools, type Tool } from '../tools';
import { activeFeatures } from '../events';
import { audioSettings, setMusic } from '../sfx';
import { nowPlaying, onTrackChange } from '../music/engine';
import { installRow } from './install';
import { openDecor } from './decor';
import { forFingers, isTouch, layout, onLayout, type Layout } from './layout';
import { openKitchen, readyDishes } from './cooking';
import { fmtNum, h, nameOf, timeAgo } from '../util';
import { LOCAL } from '../api';
import { HUD_BUTTONS, HUD_PILLS, MODE_HINTS, catalogTabBadges } from '../features/registry';
import {
  claimableQuests,
  dailyAvailable,
  openBarn,
  openFarmhouse,
  openGiftPicker,
  openNeighbors,
  openOrders,
  openCatalog,
  claimableRibbons,
  readyOrders,
  openQuests,
  openSeedPicker,
  openShop,
  socialBadge,
} from './panels';

interface HudDeps {
  store: Store;
  goHome: () => void;
  zoom: (factor: number) => void;
}

/** A painted UI icon (ui:<key>) when there is one, else the emoji (or three dots for ''). */
function uiIcon(key: string, em: string): Node {
  if (hasArt(`ui:${key}`)) return h('img', { class: 'ui-ico', src: artURL(`ui:${key}`), alt: '' });
  return em ? document.createTextNode(em) : h('span', { class: 'dots' }, h('i'), h('i'), h('i'));
}


/** Rolls a number shown in `el` towards `to`, like a little tally counter. */
const counters = new WeakMap<HTMLElement, { shown: number; to: number; raf: number }>();
function countTo(el: HTMLElement, to: number): void {
  let c = counters.get(el);
  if (!c) {
    counters.set(el, { shown: to, to, raf: 0 });
    el.textContent = fmtNum(to);
    return;
  }
  if (c.to === to) return;
  c.to = to;
  cancelAnimationFrame(c.raf);
  const from = c.shown;
  const start = performance.now();
  const dur = Math.min(700, 250 + Math.abs(to - from) * 4);
  const step = (t: number) => {
    const k = Math.min(1, (t - start) / dur);
    c!.shown = Math.round(from + (to - from) * (1 - (1 - k) ** 3));
    el.textContent = fmtNum(c!.shown);
    if (k < 1) c!.raf = requestAnimationFrame(step);
  };
  c.raf = requestAnimationFrame(step);
}

/** The level each feature's button appears at (its first quest's level). */
const FEATURE_UNLOCK: Record<string, number> = { kitties: 3, fish: 3, journal: 3, friends: 4, town: 4, garage: 4, fair: 4, blooms: 5 };

const TOOLS: { id: Tool | 'shop' | 'decor' | 'cook'; label: string; em: string; hint?: string }[] = [
  { id: 'hand', label: tr('Рука', 'Hand'), em: '✋' },
  { id: 'harvest', label: tr('Сбор', 'Harvest'), em: '🧺' },
  { id: 'plow', label: tr('Грядки', 'Plow'), em: '⛏️', hint: tr('Нажмите на траву или проведите по ней, чтобы сделать грядки по 15 монет.', 'Tap or drag across the grass to plow plots for 15 coins each.') },
  { id: 'seed', label: tr('Семена', 'Seeds'), em: '🌱' },
  { id: 'water', label: tr('Полив', 'Water'), em: '💧', hint: tr('Проведите по растущим культурам, чтобы полить их. Набрать воду можно из колодца или насоса.', 'Drag across growing crops to water them. Refill at a well or pump.') },
  { id: 'shop', label: tr('Рынок', 'Market'), em: '🛒' },
  { id: 'decor', label: tr('Украшения', 'Decorations'), em: '🌷' },
  { id: 'cook', label: tr('Готовить', 'Cook'), em: '🍳' },
  { id: 'move', label: tr('Перенести', 'Move'), em: '🔀', hint: tr('Выберите предмет, затем место, куда его перенести.', 'Choose an item, then choose where to move it.') },
  { id: 'store', label: tr('На склад', 'Store'), em: '📦', hint: tr('Нажмите на украшение, чтобы убрать его на склад во вкладке «Украшения».', 'Tap a decoration to put it in storage under Decorations.') },
  { id: 'sell', label: tr('Продать', 'Sell'), em: '💰', hint: tr('Нажмите на предмет, чтобы продать его, или на грядку, чтобы убрать её.', 'Tap an item to sell it or a plot to remove it.') },
];

export function mountHud({ store, goHome, zoom }: HudDeps): void {
  const ui = document.getElementById('ui')!;

  // --- top-left stats ---
  const levelNum = h('div', { class: 'level-badge' });
  const xpFill = h('div');
  const xpText = h('div', { class: 'xp-text' });
  const coins = h('span');
  const charm = h('span');
  const stars = h('span', { class: 'stars' });
  const farmName = h('span', { class: 'farm-name' });
  const levelPill = h(
    'div',
    { class: 'pill level-pill', title: tr('Уровень и опыт', 'Level and XP') },
    levelNum,
    h('div', null, farmName, h('div', { class: 'xpbar' }, xpFill), xpText),
  );
  const coinPill = h('div', { class: 'pill', title: tr('Монеты', 'Coins') }, h('img', { class: 'ico', src: iconURL('coin') }), coins);
  // One pill per running event currency (e.g. candy at Halloween).
  const currencyPills = new Map<string, { pill: HTMLElement; count: HTMLElement }>();
  for (const f of EVENT_FEATURE_LIST) {
    const count = h('span');
    const pill = h(
      'div',
      {
        class: 'pill candy-pill',
        title: `${f.currencyName}: spend them in the ${EVENTS[f.event].name} token shop (Decor › Seasonal)`,
        onclick: () => openDecor({ cat: 'seasonal' }),
      },
      h('img', { class: 'ico', src: iconURL(f.currency) }),
      count,
    );
    pill.style.display = 'none';
    currencyPills.set(f.currency, { pill, count });
  }
  const hud = h(
    'div',
    { class: 'hud' },
    levelPill,
    coinPill,
    h('div', { class: 'pill', title: tr('Уют фермы', 'Farm charm') }, h('img', { class: 'ico', src: iconURL('charm') }), charm, stars),
    ...[...currencyPills.values()].map((c) => c.pill),
    ...HUD_PILLS,
  );

  // --- top-right buttons ---
  const roundBtn = (key: string, em: string, label: string, onclick: () => void) => {
    const badge = h('span', { class: 'badge', style: { display: 'none' } });
    const btn = h('button', { class: 'round-btn', onclick, 'aria-label': label }, uiIcon(key, em), badge, h('small', null, label));
    return { btn, badge };
  };
  const quests = roundBtn('quests', '📜', tr('Задания', 'Quests'), openQuests);
  const neighbors = roundBtn('neighbors', '🏘️', tr('Соседи', 'Neighbors'), openNeighbors);
  const barn = roundBtn('barn', '🧺', tr('Амбар', 'Barn'), openBarn);
  const orders = roundBtn('orders', '📋', tr('Заказы', 'Orders'), openOrders);
  const daily = roundBtn('farm', '🏡', tr('Ферма', 'Farm'), openFarmhouse);
  const catalog = roundBtn('collections', '📖', tr('Коллекции', 'Collections'), () => openCatalog());
  const musicIcon = () => (audioSettings.music ? uiIcon('music', '🎵') : uiIcon('music_off', '🔇'));
  // On phones the Decor page gets a corner button instead of a dock slot.
  const decor = roundBtn('decor', '🌷', tr('Украшения', 'Decorations'), () => openDecor());
  const music = roundBtn('music', '🎵', tr('Музыка', 'Music'), () => {
    setMusic(!audioSettings.music);
    music.btn.firstChild!.replaceWith(musicIcon());
  });
  music.btn.firstChild!.replaceWith(musicIcon());
  music.btn.classList.add('small-round');
  // Each new song gets a little name card, like a radio between tracks.
  const musicTitle = () => {
    const np = nowPlaying();
  music.btn.title = audioSettings.music
    ? (np ? tr(`Сейчас играет: ${np.title}\nНажмите, чтобы выключить музыку.`, `Now playing: ${np.title}\nClick to turn the music off.`) : tr('Выключить музыку', 'Turn music off'))
    : tr('Включить музыку', 'Turn music on');
  };
  musicTitle();
  music.btn.addEventListener('mouseenter', musicTitle);
  let card: HTMLElement | null = null;
  onTrackChange((title) => {
    musicTitle();
    if (!title || !audioSettings.music) return;
    card?.remove();
    const el = (card = h('div', { class: 'now-playing' }, h('span', { class: 'np-note' }, '♪'), title));
    document.body.append(el);
    setTimeout(() => el.classList.add('out'), 4200);
    setTimeout(() => el.remove(), 5200);
  });
  // Feature buttons (fishing, critters, ...) slot in before Farm and Music.
  const extraCorner = HUD_BUTTONS.filter((b) => b.where === 'corner').map((b) => ({ def: b, ...roundBtn(b.id, b.em, b.label, b.onClick) }));
  const corner = h(
    'div',
    { class: 'corner' },
    quests.btn,
    orders.btn,
    neighbors.btn,
    barn.btn,
    catalog.btn,
    ...extraCorner.map((b) => b.btn),
    daily.btn,
    music.btn,
  );

  // Icons fly from the farm into the HUD when you earn things.
  let flying = 0;
  bus.on('fly', (icon, x, y, target) => {
    if (flying > 14) return;
    const el = target === 'coins' ? coinPill : target === 'xp' ? levelPill : barn.btn;
    const r = el.getBoundingClientRect();
    const img = h('img', { class: 'flyer', src: iconURL(icon.replace(/^icon:/, '')) });
    img.style.left = `${x - 14}px`;
    img.style.top = `${y - 14}px`;
    document.body.append(img);
    flying++;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        img.style.transform = `translate(${r.left + r.width / 2 - x}px, ${r.top + r.height / 2 - y}px) scale(0.7)`;
      }),
    );
    setTimeout(() => {
      img.remove();
      flying--;
      el.classList.remove('bump');
      void el.offsetWidth;
      el.classList.add('bump');
    }, 620);
  });

  // --- toolbar ---
  const toolButtons = new Map<string, HTMLButtonElement>();
  const seedImg = h('img', { alt: '' });
  const toolbar = h('div', { class: 'toolbar' });
  for (const t of TOOLS) {
    const em = h('span', { class: 'em' }, t.id === 'seed' ? seedImg : uiIcon(t.id === 'shop' ? 'market' : t.id, t.em));
    const cls = t.id === 'shop' ? ' · магазин' : t.id === 'decor' ? ' · украшения' : '';
    const btn = h(
      'button',
      {
        class: `tool${cls}`,
        onclick: () => {
          if (t.id === 'shop') return openShop();
          if (t.id === 'decor') return openDecor();
          if (t.id === 'cook') return openKitchen();
          if (t.id === 'seed') return openSeedPicker(null);
          setTool(t.id);
          if (t.hint) bus.emit('toast', forFingers(t.hint), 'info');
        },
      },
      em,
      t.label,
    );
    toolButtons.set(t.id, btn);
    toolbar.append(btn);
    // Feature tools sit right after Cook.
    if (t.id === 'cook')
      for (const b of HUD_BUTTONS.filter((x) => x.where === 'toolbar')) {
        const fb = h('button', { class: 'tool', style: { position: 'relative' }, onclick: b.onClick }, h('span', { class: 'em' }, uiIcon(b.id, b.em)), b.label);
        toolButtons.set(`feature:${b.id}`, fb);
        toolbar.append(fb);
      }
  }
  const waterCount = h('span', { class: 'tool-count' });
  toolButtons.get('water')?.append(waterCount);
  const hintText = h('span');
  const flipBtn = h('button', { class: 'hint-btn', onclick: () => ((tools.flip = !tools.flip), bus.emit('tool')) }, tr('↔ Повернуть', '↔ Rotate'));
  const doneBtn = h('button', { class: 'hint-btn done', onclick: () => setTool('hand') }, tr('✓ Готово', '✓ Done'));
  const hint = h('div', { class: 'mode-hint', style: { display: 'none' } }, hintText, flipBtn, doneBtn);
  // "5 things ready" is an invitation: tap it to pick up the basket.
  hint.addEventListener('click', (e) => {
    if (hint.classList.contains('nudge') && !(e.target as HTMLElement).closest('button')) setTool('harvest');
  });

  // --- zoom ---
  const zoomBox = h(
    'div',
    { class: 'zoom' },
    h('button', { class: 'round-btn', onclick: () => zoom(1.2), 'aria-label': tr('Приблизить', 'Zoom in') }, '+'),
    h('button', { class: 'round-btn', onclick: () => zoom(1 / 1.2), 'aria-label': tr('Отдалить', 'Zoom out') }, '−'),
  );

  // --- visit banner ---
  const visitWho = h('div', { class: 'who' });
  const visitSub = h('div', { class: 'sub' });
  const giftBtn = h('button', { class: 'btn pink' }, tr('🎁 Подарок', '🎁 Gift'));
  const banner = h(
    'div',
    { class: 'visit-banner', style: { display: 'none' } },
    h('div', null, visitWho, visitSub),
    giftBtn,
    h('button', { class: 'btn green', onclick: goHome }, tr('🏠 Домой', '🏠 Home')),
  );
  giftBtn.addEventListener('click', () => {
    if (store.visit) openGiftPicker(store.visit.owner.username);
  });

  // --- phone layout ---
  // A six-slot dock: the everyday tools stay out and the rest wait in a tray
  // behind "More". The busiest corner buttons stay on screen and the rest
  // live in a Farm Menu sheet.
  const toolOrder = [...toolbar.children] as HTMLElement[];
  // Seeds plow fresh ground by themselves, so the plow can wait in the tray.
  const DOCK = new Set(['hand', 'harvest', 'seed', 'water', 'shop']);
  const trayTools = [...toolButtons].filter(([id]) => !DOCK.has(id) && id !== 'decor').map(([, b]) => b);
  const moreBadge = h('span', { class: 'badge', style: { display: 'none' } });
  const moreTools = h('button', { class: 'tool more-tools', 'aria-label': tr('Другие инструменты', 'More tools') }, h('span', { class: 'em' }, uiIcon('more_tools', '')), tr('Ещё', 'More'), moreBadge);
  const tray = h('div', { class: 'tool-tray' });
  const closeTray = () => {
    tray.classList.remove('open');
    moreTools.classList.remove('open');
  };
  moreTools.addEventListener('click', () => {
    const open = !tray.classList.contains('open');
    if (open) {
      // Pop up just above the More button, wherever the toolbar puts it.
      const r = moreTools.getBoundingClientRect();
      tray.style.right = `${Math.max(8, window.innerWidth - r.right - 4)}px`;
      tray.style.bottom = `${window.innerHeight - toolbar.getBoundingClientRect().top + 12}px`;
    }
    tray.classList.toggle('open', open);
    moreTools.classList.toggle('open', open);
  });
  tray.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button')) closeTray();
  });

  const cornerOrder = [...corner.children] as HTMLElement[];
  const ON_SCREEN = new Set<HTMLElement>([quests.btn, orders.btn, barn.btn, decor.btn]);
  const drawerGrid = h('div', { class: 'drawer-grid' });
  const drawerBack = h(
    'div',
    { class: 'drawer-back' },
    h('div', { class: 'drawer' }, h('div', { class: 'drawer-handle' }), h('div', { class: 'drawer-title' }, tr('Меню фермы', 'Farm menu')), drawerGrid, installRow()),
  );
  const closeDrawer = () => drawerBack.classList.remove('open');
  const menu = roundBtn('menu', '', tr('Меню', 'Menu'), () => drawerBack.classList.add('open'));
  menu.btn.classList.add('menu-btn');
  drawerBack.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === drawerBack || t.closest('button')) closeDrawer();
  });
  document.addEventListener('pointerdown', (e) => {
    const t = e.target as Node;
    if (tray.classList.contains('open') && !tray.contains(t) && !moreTools.contains(t)) closeTray();
  });
  // Tablets with keyboards: Esc puts the menu sheet and tool tray away too.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeTray();
    closeDrawer();
  });

  ui.append(hud, corner, toolbar, tray, hint, zoomBox, banner, drawerBack);
  // A tap shouldn't leave a keyboard focus ring behind once Esc is pressed.
  for (const el of [corner, toolbar, zoomBox])
    el.addEventListener('pointerup', (e) => (e.target as HTMLElement).closest('button')?.blur());

  const setBadge = (badge: HTMLElement, n: number) => {
    badge.style.display = n > 0 ? 'grid' : 'none';
    badge.textContent = n > 9 ? '9+' : String(n);
  };

  // The farm only changes with an action (a new state object), but the HUD redraws every second.
  const charmOf = new WeakMap<object, number>();
  let shownStars = -1;
  const render = () => {
    const st = store.state;
    const lo = xpForLevel(st.level);
    const hi = xpForLevel(st.level + 1);
    levelNum.textContent = String(st.level);
    farmName.textContent = st.name;
    xpFill.style.width = `${Math.min(100, ((st.xp - lo) / Math.max(1, hi - lo)) * 100)}%`;
    xpText.textContent = `${fmtNum(st.xp - lo)} / ${fmtNum(hi - lo)} XP`;
    countTo(coins, st.coins);
    // The headline festival's currency always shows; overlapping ones once you have some.
    const running = activeFeatures(store.now());
    const live = new Set(running.map((f) => f.currency));
    for (const [cur, c] of currencyPills) {
      const n = st.inventory[cur] ?? 0;
      c.count.textContent = fmtNum(n);
      c.pill.style.display = live.has(cur) && (n > 0 || running[0]?.currency === cur) ? 'flex' : 'none';
    }
    let c = charmOf.get(st);
    if (c === undefined) charmOf.set(st, (c = farmCharm(st)));
    countTo(charm, c);
    const s = charmStars(c);
    if (s !== shownStars) {
      shownStars = s;
      stars.replaceChildren('★'.repeat(s), h('span', { style: { opacity: '0.3' } }, '★'.repeat(5 - s)));
    }

    const claimable = claimableQuests();
    setBadge(quests.badge, claimable);
    quests.btn.classList.toggle('pulse', claimable > 0);
    setBadge(neighbors.badge, socialBadge());
    setBadge(daily.badge, dailyAvailable() ? 1 : 0);
    setBadge(barn.badge, st.inventory.mystery_gift ?? 0);
    setBadge(orders.badge, readyOrders());
    setBadge(catalog.badge, claimableRibbons() + catalogTabBadges());
    for (const b of extraCorner) {
      setBadge(b.badge, b.def.badge?.() ?? 0);
      b.btn.classList.toggle('pulse', !!b.def.pulse?.());
      b.btn.style.display = store.visit && b.def.hideWhileVisiting ? 'none' : '';
    }
    for (const def of HUD_BUTTONS.filter((x) => x.where === 'toolbar')) {
      const btn = toolButtons.get(`feature:${def.id}`);
      if (!btn) continue;
      let b = btn.querySelector('.badge') as HTMLElement | null;
      if (!b) btn.append((b = h('span', { class: 'badge' })));
      setBadge(b, def.badge?.() ?? 0);
      btn.classList.toggle('pulse', !!def.pulse?.());
      btn.classList.toggle('active', !!def.active?.());
    }
    const cookBtn = toolButtons.get('cook');
    if (cookBtn) {
      let b = cookBtn.querySelector('.badge') as HTMLElement | null;
      if (!b) {
        b = h('span', { class: 'badge' });
        cookBtn.style.position = 'relative';
        cookBtn.append(b);
      }
      setBadge(b, readyDishes());
    }

    const seed = CROPS[tools.seed];
    const seedSrc = iconURL(seed?.id ?? 'strawberry');
    if (seedImg.getAttribute('src') !== seedSrc) seedImg.src = seedSrc;
    for (const [id, btn] of toolButtons) if (!id.startsWith('feature:')) btn.classList.toggle('active', id === tools.tool);
    const lvl = waterLevel(st, store.now());
    waterCount.textContent = `${lvl}`;
    waterCount.classList.toggle('empty', lvl === 0);

    const visiting = store.visit;
    toolbar.style.display = visiting ? 'none' : 'flex';
    banner.style.display = visiting ? 'flex' : 'none';
    hint.style.display = 'none';
    if (visiting) {
      visitWho.textContent = tr(`В гостях на ферме «${visiting.state.name}»`, `Visiting ${visiting.state.name}`);
      const helps = tr(`Можно помочь сегодня: ${visiting.helpsLeft}/5`, `Helps left today: ${visiting.helpsLeft}/5`);
      const shared = visiting.sharedAt === undefined ? '' : tr(
        `Ссылка создана ${timeAgo(visiting.sharedAt, store.now())}`, `shared ${timeAgo(visiting.sharedAt, store.now())}`,
      );
      // A farm from a link on the server build is just for looking: there's no one there to help.
      const parts = visiting.sharedAt === undefined ? [helps] : LOCAL ? [helps, shared] : [shared];
      visitSub.textContent = [visiting.owner.displayName ?? visiting.owner.username.replace('_', ' '), tr(`Ур. ${visiting.state.level}`, `Lv. ${visiting.state.level}`), ...parts].join(' · ');
      giftBtn.style.display = visiting.sharedAt === undefined ? '' : 'none';
      giftBtn.disabled = visiting.giftSent;
      giftBtn.textContent = visiting.giftSent ? tr('🎁 Подарок отправлен', '🎁 Gift sent') : tr('🎁 Подарок', '🎁 Gift');
    } else {
      let text = MODE_HINTS.map((f) => f()).find(Boolean) ?? '';
      if (text) {
        /* a feature's tool */
      } else if (tools.tool === 'harvest') {
        const n = needsAttention(st, store.now());
        text = `🧺 ${n ? tr(`Готово к сбору: ${n}`, `${n} ready`) : tr('Пока ничего не созрело', 'Nothing is ready yet')} · ${isTouch() ? tr('Проведите по урожаю · перемещайтесь двумя пальцами', 'Drag to harvest · use two fingers to move') : tr('Проведите по ферме, чтобы собрать урожай · Esc — отмена', 'Drag to harvest · Esc cancels')}`;
      } else if (tools.tool === 'seed') {
        const crop = seed ? nameOf(seed.id) : '';
        text = `🌱 ${tr(`Посев: ${crop}`, `Planting ${crop}`)} · ${isTouch() ? tr('Проведите по грядкам · перемещайтесь двумя пальцами', 'Drag over plots · use two fingers to move') : tr('Проведите по грядкам, чтобы посадить семена · Esc — отмена', 'Drag over plots to sow · Esc cancels')}`;
      } else if (tools.tool === 'plow') text = `⛏️ ${tr('Грядки', 'Plowing')} · ${isTouch() ? tr('Проведите по траве · перемещайтесь двумя пальцами', 'Drag over grass · use two fingers to move') : tr('Проведите по траве, чтобы сделать грядки · Esc — отмена', 'Drag over grass to plow · Esc cancels')}`;
      else if (tools.tool === 'water') {
        const lvl = waterLevel(st, store.now());
        text = lvl ? `💧 ${tr(`Вода: ${lvl}/${CAN_SIZE}`, `${lvl}/${CAN_SIZE} in your can`)} · ${isTouch() ? tr('Проведите по растущим культурам', 'Drag over growing crops') : tr('Проведите по растущим культурам · Esc — отмена', 'Drag over growing crops · Esc cancels')}` : tr('💧 Лейка пуста. Наберите воду из колодца или насоса либо подождите.', '💧 Your watering can is empty. Refill it at a well or pump, or wait.');
      }
      else if (tools.tool === 'place') text = tr('📍 Размещение · R — повернуть · правая кнопка или Esc — отменить', '📍 Placing · R rotates · right click or Esc cancels');
      else if (tools.tool === 'move') text = tools.moving ? tr('🔀 Выберите свободное место · R — повернуть', '🔀 Choose a free spot · R rotates') : tr('🔀 Выберите, что переместить', '🔀 Choose something to move');
      else if (tools.tool === 'store') text = tr('📦 Выберите украшение для хранения', '📦 Choose a decoration to store');
      else if (tools.tool === 'sell') text = tr('💰 Выберите, что продать', '💰 Choose something to sell');
      else {
        const n = needsAttention(st, store.now());
        if (n) text = tr(`✨ Готово к сбору: ${n} · нажмите, чтобы собрать`, `✨ Ready to harvest: ${n} · ${isTouch() ? 'tap' : 'click'} here`);
      }
      if (text) {
        const touch = isTouch();
        hintText.textContent = forFingers(text);
        // Fingers have no Esc or R key: give them buttons instead.
        const working = tools.tool !== 'hand';
        flipBtn.style.display = touch && (tools.tool === 'place' || (tools.tool === 'move' && tools.moving)) ? '' : 'none';
        doneBtn.style.display = touch && working ? '' : 'none';
        hint.classList.toggle('has-btns', touch && working);
        hint.classList.toggle('nudge', tools.tool === 'hand');
        hint.style.display = 'flex';
      }
    }
  };

  // The phone's dock and menu collect the badges of what they hide.
  const sumBadges = (els: Iterable<Element>) => {
    let n = 0;
    let pulse = false;
    for (const el of els) {
      if ((el as HTMLElement).style.display === 'none' || el.classList.contains('locked-out')) continue;
      const b = el.querySelector('.badge') as HTMLElement | null;
      if (b && b.style.display !== 'none') n += b.textContent === '9+' ? 10 : Number(b.textContent) || 0;
      pulse ||= el.classList.contains('pulse');
    }
    return { n, pulse };
  };
  const renderPhone = () => {
    if (!moreTools.isConnected) return;
    const m = sumBadges(drawerGrid.children);
    setBadge(menu.badge, m.n);
    menu.btn.classList.toggle('pulse', m.pulse);
    const t = sumBadges(tray.children);
    setBadge(moreBadge, t.n);
    moreTools.classList.toggle('active', trayTools.some((b) => b.classList.contains('active')));
  };

  const applyLayout = (l: Layout) => {
    closeTray();
    closeDrawer();
    const phone = l === 'phone';
    for (const b of toolOrder) toolbar.append(b);
    for (const b of cornerOrder) corner.append(b);
    moreTools.remove();
    menu.btn.remove();
    decor.btn.remove();
    if (phone) {
      toolButtons.get('decor')?.remove();
      corner.insertBefore(decor.btn, barn.btn.nextSibling);
      for (const b of trayTools) tray.append(b);
      toolbar.append(moreTools);
      for (const b of cornerOrder) if (!ON_SCREEN.has(b)) drawerGrid.append(b);
      corner.append(menu.btn);
    } else if (toolbar.getClientRects().length && toolbar.scrollWidth > toolbar.clientWidth + 1) {
      // A tablet held upright can't fit every tool: tuck the extras behind More, as on a phone.
      for (const b of trayTools) tray.append(b);
      toolbar.append(moreTools);
    }
    render();
    renderPhone();
  };
  let refit = 0;
  window.addEventListener('resize', () => {
    clearTimeout(refit);
    refit = window.setTimeout(() => layout() !== 'phone' && applyLayout(layout()), 200);
  });

  // A new farm starts simple: buttons for side activities wait for the level
  // their first quest arrives at, then appear with a gentle pulse.
  const UNLOCK_AT: [HTMLElement | undefined, number][] = [
    [toolButtons.get('move'), 2],
    [toolButtons.get('store'), 2],
    [toolButtons.get('sell'), 2],
    [toolButtons.get('cook'), 2],
    [orders.btn, 2],
    [neighbors.btn, 2],
    [catalog.btn, 3],
    ...extraCorner.map((b): [HTMLElement, number] => [b.btn, FEATURE_UNLOCK[b.def.id] ?? 1]),
    ...HUD_BUTTONS.filter((b) => b.where === 'toolbar').map((b): [HTMLElement | undefined, number] => [toolButtons.get(`feature:${b.id}`), FEATURE_UNLOCK[b.id] ?? 1]),
  ];
  let unlockedSoFar: Set<HTMLElement> | null = null;
  const applyUnlocks = () => {
    const level = store.state.level;
    const now = new Set<HTMLElement>();
    for (const [el, at] of UNLOCK_AT) {
      if (!el) continue;
      const open = level >= at;
      el.classList.toggle('locked-out', !open);
      if (!open) continue;
      now.add(el);
      // Only pulse buttons that appear while you play, not on every page load.
      if (unlockedSoFar && !unlockedSoFar.has(el)) {
        el.classList.add('just-unlocked');
        el.addEventListener('click', () => el.classList.remove('just-unlocked'), { once: true });
      }
    }
    const grew = !!unlockedSoFar && now.size !== unlockedSoFar.size;
    unlockedSoFar = now;
    moreTools.classList.toggle('locked-out', !trayTools.some((b) => !b.classList.contains('locked-out')));
    // New tools might not fit on a tablet toolbar any more.
    if (grew && layout() !== 'phone') applyLayout(layout());
  };
  applyUnlocks();
  store.onChange(applyUnlocks);

  store.onChange(render);
  store.onChange(renderPhone);
  bus.on('tool', render);
  bus.on('tool', renderPhone);
  setInterval(renderPhone, 1000);
  // The toolbar may not have been on screen (or its font loaded) when the layout was first fitted.
  setInterval(() => {
    if (layout() !== 'phone' && !moreTools.isConnected && toolbar.getClientRects().length && toolbar.scrollWidth > toolbar.clientWidth + 1) applyLayout(layout());
  }, 1000);
  onLayout(applyLayout);
  applyLayout(layout());
  setInterval(render, 1000);
  render();
}
