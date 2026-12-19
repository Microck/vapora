# vapora docs

Fumadocs + Next.js static documentation site for Vapora 2.2.7.

```sh
npm ci
npm run dev
npm run verify
```

Run commands in this directory with Node.js 24+. `npm run build` exports the static site to `out/` for deployment at the domain root. Search runs locally in the browser against `/api/search`, with dual-mode light/dark theming, static Open Graph images, per-page Markdown exports under `/llms.mdx/docs/`, SSR Mermaid diagrams, and KaTeX scoring formulas.

Content lives in `content/docs/`; sidebar ordering lives in `meta.json`. `scripts/assets.mjs` copies screenshots, fonts, and brand icons before dev and build. See [maintenance and deployment](content/docs/project/documentation.mdx).
