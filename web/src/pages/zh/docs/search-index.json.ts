import type { APIRoute } from 'astro';
import { buildDocsSearchIndex } from '../../../lib/docs-index';

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(JSON.stringify(buildDocsSearchIndex('zh')), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
