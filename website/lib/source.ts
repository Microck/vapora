import { docs } from '@/.source/server';
import { llms, loader, type InferPageType } from 'fumadocs-core/source';

export const source = loader({
  baseUrl: '/docs',
  source: docs.toFumadocsSource(),
});

export type DocsPageType = InferPageType<typeof source>;

export function getPageImageUrl(page: DocsPageType) {
  const segments = [...page.slugs, 'image.png'];
  return {
    segments,
    url: ['/og/docs', ...segments].join('/'),
  };
}

export function getPageMarkdownUrl(page: DocsPageType) {
  const segments = page.slugs.length > 0
    ? [...page.slugs.slice(0, -1), `${page.slugs[page.slugs.length - 1]}.md`]
    : ['index.md'];
  return {
    segments,
    url: ['/llms.mdx/docs', ...segments].join('/'),
  };
}

export const docsLlms = llms(source, {
  renderPage: async (page) =>
    `# ${page.data.title} (${page.url})\n\n${await page.data.getText('processed')}`,
});
