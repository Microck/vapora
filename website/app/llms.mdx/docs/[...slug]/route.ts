import { notFound } from 'next/navigation';
import { getPageMarkdownUrl, source } from '@/lib/source';

export const dynamic = 'force-static';

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string[] }> },
): Promise<Response> {
  const { slug } = await params;
  const normalized = slug.map((segment, index) =>
    index === slug.length - 1 ? segment.replace(/\.md$/, '') : segment,
  );
  const pageSlugs =
    normalized.length === 1 && normalized[0] === 'index' ? [] : normalized;
  const page = source.getPage(pageSlugs);
  if (!page) notFound();

  const markdown = `# ${page.data.title} (${page.url})\n\n${await page.data.getText('processed')}`;
  return new Response(markdown, {
    headers: { 'content-type': 'text/markdown; charset=utf-8' },
  });
}

export function generateStaticParams() {
  return source.getPages().map((page) => ({
    slug: getPageMarkdownUrl(page).segments,
  }));
}
