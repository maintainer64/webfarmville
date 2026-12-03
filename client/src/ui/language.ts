import { language, setLanguage, tr, type Locale } from '../i18n';
import { h } from '../util';
import { toast } from './dom';

export function languagePicker(beforeChange?: () => boolean | Promise<boolean>): HTMLElement {
  const group = h('div', { class: 'inline language-picker', role: 'group', 'aria-label': tr('Язык', 'Language') });
  const buttons: HTMLButtonElement[] = [];
  const choices: [Locale, string][] = [['ru', 'Русский'], ['en', 'English']];
  for (const [locale, label] of choices) {
    const button = h('button', {
      class: `btn small${locale === language ? ' green' : ''}`,
      type: 'button',
      lang: locale,
      'aria-pressed': String(locale === language),
      onclick: async () => {
        if (locale === language) return;
        for (const option of buttons) option.disabled = true;
        try {
          if (beforeChange && !await beforeChange()) {
            toast(tr('Подождите, пока ферма сохранится.', 'Wait for the farm to finish saving.'));
            return;
          }
          setLanguage(locale);
        } catch {
          toast(tr('Не удалось сохранить язык.', 'Could not save the language.'), 'error');
        } finally {
          for (const option of buttons) option.disabled = false;
        }
      },
    }, label);
    buttons.push(button);
    group.append(button);
  }
  return group;
}
