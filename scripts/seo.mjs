// SPDX-License-Identifier: GPL-3.0-or-later
// Writes dist/robots.txt and dist/sitemap.xml for the published site.
//   node scripts/seo.mjs dist [site-url]
// The site URL defaults to SITE_URL, then to the GitHub Pages address.
// <lastmod> is the date of the last commit (or today outside git).
import { execSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const dist = process.argv[2] || 'dist';
let site = process.argv[3] || process.env.SITE_URL || 'https://paulzaim.github.io/allegro-brd-viewer/';
if (!site.endsWith('/')) site += '/';

let lastmod;
try { lastmod = execSync('git log -1 --format=%cs', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
if (!/^\d{4}-\d{2}-\d{2}$/.test(lastmod || '')) lastmod = new Date().toISOString().slice(0, 10);

const xmlEsc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
await writeFile(path.join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${xmlEsc(site)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`);

// The app is one page; everything else is code and assets with nothing to index.
await writeFile(path.join(dist, 'robots.txt'), `User-agent: *
Allow: /
Disallow: /vendor/
Disallow: /fonts/

Sitemap: ${site}sitemap.xml
`.replace(/Disallow: \//g, `Disallow: ${new URL(site).pathname}`));
console.log(`robots.txt and sitemap.xml for ${site} (lastmod ${lastmod})`);
