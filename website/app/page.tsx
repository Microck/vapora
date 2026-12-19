import Link from 'next/link';
import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { VaporaEyeMark } from '@/components/brand-logo';
import { homeOptions } from '@/lib/layout.shared';
import { githubUrl, releasesUrl } from '@/lib/shared';

const quickStartSnippet = [
  `git clone ${githubUrl}.git`,
  'cd vapora',
  'npm ci && npm run build',
  '',
  "export STEAM_API_KEY='YOUR_KEY'",
  "npm start -- estimate 76561198000000000 --depth 1",
  "npm start -- scan 76561198000000000 --preset inner",
].join('\n');

const highlights = [
  {
    title: 'Explore friend networks',
    description:
      'Inspect communities, hubs, and profile details inside a responsive local graph with saved profile pictures.',
    href: '/docs/guides/network/',
  },
  {
    title: 'Rerank saved runs offline',
    description:
      'Adjust mutual, Jaccard, group, and game weights on completed checkpoints without repeating Steam requests.',
    href: '/docs/guides/ranking/',
  },
  {
    title: 'Inspect dated account history',
    description:
      'Review historical names, avatars, friendship periods, and comments while keeping source dates separate from live scans.',
    href: '/docs/guides/history/',
  },
  {
    title: 'Export JSON, Gephi, and Obsidian',
    description:
      'Download reproducible JSON records, Gephi CSV tables, or a plugin-free Obsidian vault from any completed run.',
    href: '/docs/reference/exports/',
  },
] as const;

export default function HomePage() {
  return (
    <HomeLayout {...homeOptions()}>
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-16 px-6 py-14 sm:py-20">
        <section className="grid items-center gap-10 lg:grid-cols-[1.08fr_0.92fr]">
          <div className="flex flex-col items-start gap-6">
            <div className="inline-flex items-center gap-2.5 rounded-md border border-fd-border bg-fd-card px-3 py-1.5 text-sm font-medium text-fd-muted-foreground">
              <VaporaEyeMark className="h-3.5 w-6 text-fd-primary" />
              <span>Desktop app, browser UI, and CLI</span>
            </div>

            <h1 className="text-3xl font-bold tracking-tight text-fd-foreground sm:text-5xl">
              Explore public Steam friend networks locally
            </h1>

            <p className="max-w-xl text-base leading-relaxed text-fd-muted-foreground sm:text-lg">
              Vapora scans public Steam profiles, maps communities and hubs, tracks dated account
              history, and keeps every checkpoint and export on your own machine.
            </p>

            <div className="flex flex-wrap items-center gap-3">
              <Link
                href="/docs/"
                className="inline-flex items-center justify-center rounded-md bg-fd-primary px-5 py-2.5 text-sm font-semibold text-fd-primary-foreground transition-opacity hover:opacity-90"
              >
                Read the docs
              </Link>
              <Link
                href="/docs/getting-started/first-scan/"
                className="inline-flex items-center justify-center rounded-md border border-fd-border bg-fd-card px-5 py-2.5 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent"
              >
                Run your first scan
              </Link>
              <a
                href={releasesUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center justify-center rounded-md border border-fd-border px-5 py-2.5 text-sm font-medium text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground"
              >
                Download desktop app
              </a>
            </div>
          </div>

          <div className="overflow-hidden rounded-lg border border-fd-border bg-fd-card">
            <div className="flex items-center justify-between border-b border-fd-border bg-fd-muted px-4 py-2.5 text-xs font-medium text-fd-muted-foreground">
              <span>Quick start from source</span>
              <span>Node.js 24+</span>
            </div>
            <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-6 text-fd-foreground">
              <code>{quickStartSnippet}</code>
            </pre>
            <div className="border-t border-fd-border bg-fd-muted/60 px-4 py-2.5 text-xs text-fd-muted-foreground">
              Desktop downloads for Windows, Linux, and macOS need no Node.js or Python setup.
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <div className="overflow-hidden rounded-lg border border-fd-border bg-fd-card p-2">
            <img
              src="/screenshots/network.png"
              alt="Vapora network explorer displaying local fixture profiles colored by community"
              className="h-auto w-full rounded border border-fd-border"
            />
          </div>
          <p className="text-xs text-fd-muted-foreground">
            Network explorer rendered from local fixture profiles. Private, skipped, and
            unavailable observations remain explicit instead of appearing as empty friend lists.
          </p>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          {highlights.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="group flex flex-col gap-2 rounded-lg border border-fd-border bg-fd-card p-5 transition-colors hover:border-fd-primary hover:bg-fd-accent/40"
            >
              <h2 className="text-base font-semibold text-fd-foreground group-hover:text-fd-primary">
                {item.title}
              </h2>
              <p className="text-sm leading-relaxed text-fd-muted-foreground">
                {item.description}
              </p>
            </Link>
          ))}
        </section>

        <section className="flex flex-wrap items-center justify-between gap-4 border-t border-fd-border pt-6 text-sm text-fd-muted-foreground">
          <p>
            Vapora uses public Steam Web API observations and does not bypass privacy. Scores are
            heuristics and do not prove real-life relationships or residence.
          </p>
          <div className="flex flex-wrap items-center gap-4">
            <Link href="/docs/reference/cli/" className="text-fd-primary hover:underline">
              CLI reference
            </Link>
            <Link href="/docs/reference/scoring/" className="text-fd-primary hover:underline">
              Scoring formulas
            </Link>
            <Link href="/docs/explanation/privacy/" className="text-fd-primary hover:underline">
              Privacy and limits
            </Link>
          </div>
        </section>
      </main>
    </HomeLayout>
  );
}
