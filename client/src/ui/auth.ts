import { LOCAL, type AuthOptions, type MePayload } from '../api';
import { createLocalFarm } from '../local';
import { pickBackup } from './backup';
import { DECORATION_LIST, type FarmSnapshot } from '@farm/shared';
import { artURL, hasArt, iconURL } from '../art';
import { featuredEvent } from '../events';
import { h } from '../util';
import { tr } from '../i18n';
import { languagePicker } from './language';

/** Cute farm friends wandering across the title screen. */
function titleScenery(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const parade = h('div', { class: 'parade' });
  const walkers = ['animal:chicken', 'animal:sheep', 'animal:cow', 'animal:pig', 'animal:rabbit', 'animal:duck', 'animal:goat'];
  walkers.forEach((key, i) => {
    if (!hasArt(key)) return;
    // The walker moves right; the animal inside is mirrored to face that way.
    const walker = h('span', { class: 'walker' }, h('img', { src: artURL(key), alt: '' }));
    walker.style.animationDuration = `${26 + (i % 3) * 4}s`;
    walker.style.animationDelay = `${-i * 4.2}s`;
    parade.append(walker);
  });
  out.push(parade);
  const decos: [string, string, string, string][] = [
    ['deco:cherry_blossom', '4%', '8%', '150px'],
    ['building:mill', '78%', '4%', '170px'],
    ['deco:sunflower_row', '8%', '62%', '120px'],
    ['deco:hot_air_balloon', '72%', '52%', '120px'],
    ['tree:apple_tree:ready', '86%', '60%', '110px'],
    ['deco:scarecrow', '16%', '40%', '90px'],
  ];
  // Dress the title screen for whatever festival is on.
  const feature = featuredEvent(Date.now());
  if (feature) {
    const spots: [string, string, string][] = [
      ['22%', '74%', '90px'],
      ['66%', '24%', '80px'],
      ['2%', '36%', '140px'],
      ['88%', '30%', '110px'],
      ['40%', '4%', '80px'],
    ];
    const festive = DECORATION_LIST.filter((d) => d.event === feature.event).slice(0, spots.length);
    festive.forEach((d, i) => decos.push([`deco:${d.id}`, ...spots[i]]));
  }
  decos.forEach(([key, left, top, size], i) => {
    if (!hasArt(key)) return;
    const img = h('img', { class: 'title-deco', src: artURL(key), alt: '' });
    Object.assign(img.style, { left, top, width: size, animationDelay: `${-i * 0.7}s` });
    out.push(img);
  });
  return out;
}

export function showAuth(invite: FarmSnapshot | null, options: AuthOptions, inviteHash: string): Promise<MePayload> {
  return new Promise((resolve) => {
    const card = h(
      LOCAL ? 'form' : 'div',
      { class: 'auth-card' },
      h('img', { class: 'auth-logo', src: iconURL('sunflower'), alt: '' }),
      h('h1', null, tr('Ферма «Мидоубрук»', 'Meadowbrook Farm')),
      h('p', null, LOCAL
        ? tr('Выращивайте урожай и ухаживайте за животными. Ферма сохраняется на этом устройстве.', 'Grow crops and raise animals. Your farm is saved on this device.')
        : tr('Выращивайте урожай, ухаживайте за животными, украшайте ферму и ходите в гости к соседям.', 'Grow crops, raise animals, decorate your farm, and visit your neighbors.')),
      invite ? h('div', { class: 'auth-invite' }, tr(`Приглашение от ${invite.by.replace('_', ' ')} на ферму «${invite.name}».`, `${invite.by.replace('_', ' ')} invited you to visit ${invite.name}.`)) : null,
    );
    const screen = h('div', { class: 'auth' }, ...titleScenery(), card);
    document.body.append(screen);
    const picker = languagePicker(() => {
      if (invite && inviteHash) history.replaceState(null, '', location.pathname + location.search + inviteHash);
      return true;
    });
    const error = h('div', { class: 'auth-error', role: 'status' });
    if (LOCAL) {
      const nameLabel = tr('Ваше имя', 'Your name');
      const name = h('input', { class: 'field', placeholder: nameLabel, 'aria-label': nameLabel, maxlength: 16 });
      const submit = h('button', { class: 'btn green big', type: 'submit' }, tr('Создать ферму', 'Start your farm'));
      const restore = h('button', {
        class: 'btn ghost small',
        type: 'button',
        onclick: () => pickBackup().then(() => location.reload())
          .catch((err: Error) => { error.textContent = err.message; }),
      }, tr('📂 Восстановить из копии', '📂 Restore from backup'));
      card.append(name, error, submit, restore, picker);
      card.addEventListener('submit', async (event) => {
        event.preventDefault();
        submit.disabled = true;
        error.textContent = '';
        try {
          const me = await createLocalFarm(name.value);
          screen.remove();
          resolve(me);
        } catch (err) {
          error.textContent = (err as Error).message;
        } finally {
          submit.disabled = false;
        }
      });
      name.focus();
      return;
    }

    const currentUrl = new URL(location.href);
    if (currentUrl.searchParams.get('oidc') === 'failed') {
      error.textContent = tr('Не удалось войти. Попробуйте ещё раз.', 'Unable to sign in. Please try again.');
      currentUrl.searchParams.delete('oidc');
      history.replaceState(null, '', currentUrl);
    }
    if (!options.openId) {
      error.textContent = tr('Вход на ферму пока не настроен.', 'Farm sign-in has not been configured.');
      card.append(error, picker);
      return;
    }
    const signIn = h('a', {
      class: 'btn green big',
      href: '/api/auth/oidc/start',
      onclick: () => {
        if (inviteHash && invite) sessionStorage.setItem('pendingFarmInvite', inviteHash);
      },
    }, tr(`Войти через ${options.openId}`, `Sign in with ${options.openId === 'Яндекс ID' ? 'Yandex ID' : options.openId}`));
    card.append(signIn, error, picker);
    signIn.focus();
  });
}
