import type { Lang } from '../i18n/translations';
import type { DocsLocaleMessages } from './docs';
import en from './docs-locales/en';
import zh from './docs-locales/zh';
import ja from './docs-locales/ja';
import ko from './docs-locales/ko';
import de from './docs-locales/de';
import fr from './docs-locales/fr';
import es from './docs-locales/es';
import pt from './docs-locales/pt';
import it from './docs-locales/it';
import pl from './docs-locales/pl';
import nl from './docs-locales/nl';
import tr from './docs-locales/tr';
import sv from './docs-locales/sv';
import uk from './docs-locales/uk';

export const DOCS_I18N: Partial<Record<Lang, DocsLocaleMessages>> & { en: DocsLocaleMessages } = {
  en,
  zh,
  ja,
  ko,
  de,
  fr,
  es,
  pt,
  it,
  pl,
  nl,
  tr,
  sv,
  uk,
};
