import { generateOGImage } from 'fumadocs-ui/og';
import { notFound } from 'next/navigation';
import { VaporaOgIcon } from '@/components/brand-logo';
import { appName } from '@/lib/shared';
import { getPageImageUrl, source } from '@/lib/source';

export const dynamic = 'force-static';

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string[] }> },
) {
  const { slug } = await params;
  const page = source.getPage(slug.slice(0, -1));
  if (!page) notFound();

  return generateOGImage({
    title: page.data.title,
    description: page.data.description,
    site: appName,
    primaryColor: 'rgba(222, 205, 123, 0.28)',
    primaryTextColor: '#decd7b',
    icon: <VaporaOgIcon />,
  });
}

export function generateStaticParams() {
  return source.getPages().map((page) => ({
    slug: getPageImageUrl(page).segments,
  }));
}
