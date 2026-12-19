export const appName = 'Vapora';
export const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://vapora.micr.dev';
export const gitConfig = {
  user: 'Microck',
  repo: 'vapora',
  branch: 'main',
  docsPath: 'website/content/docs',
} as const;
export const githubUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
export const releasesUrl = `${githubUrl}/releases/latest`;
