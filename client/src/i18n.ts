export type Locale = 'ru' | 'en';

const LANGUAGE_KEY = 'farm.language';

function savedLanguage(): Locale {
  try {
    return localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'ru';
  } catch {
    return 'ru';
  }
}

export const language = savedLanguage();

export function tr(russian: string, english: string): string {
  return language === 'ru' ? russian : english;
}

export function setLanguage(next: Locale): void {
  localStorage.setItem(LANGUAGE_KEY, next);
  location.reload();
}
