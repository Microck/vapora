import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { VaporaWordmark } from '@/components/brand-logo';
import { githubUrl, releasesUrl } from '@/lib/shared';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: <VaporaWordmark />,
      url: '/',
    },
    githubUrl,
    themeSwitch: {
      enabled: true,
    },
    links: [
      {
        text: 'Downloads',
        url: releasesUrl,
        external: true,
      },
    ],
  };
}

export function homeOptions(): BaseLayoutProps {
  return {
    ...baseOptions(),
    links: [
      {
        text: 'Documentation',
        url: '/docs/',
        active: 'nested-url',
      },
      {
        text: 'CLI Reference',
        url: '/docs/reference/cli/',
      },
      {
        text: 'Downloads',
        url: releasesUrl,
        external: true,
      },
    ],
  };
}
