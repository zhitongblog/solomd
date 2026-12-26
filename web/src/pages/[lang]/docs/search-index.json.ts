import type { APIRoute } from 'astro';
import { OTHER_LANGS } from '../../../data/docs';
import type { Lang } from '../../../i18n/translations';
import { buildDocsSearchIndex } from '../../../lib/docs-index';

export const prerender = true;

export function getStaticPaths() {
  return OTHER_LANGS.map((lang) => ({ params: { lang } }));
}

export const GET: APIRoute = ({ params }) => {
  const lang = params.lang as Lang;
  return new Response(JSON.stringify(buildDocsSearchIndex(lang)), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
