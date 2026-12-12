import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

/**
 * Cache-busting without a build step.
 *
 * Every HTML page is served with its local JS/CSS references rewritten to
 * `/app.js?v=<content hash>`. HTML is never cached, assets with a `v` are
 * cached forever. After a deploy, the very next page load fetches the new
 * assets, so a browser never runs old JS against a new server.
 */
const ASSET_REF = /((?:src|href)=")\/([\w.-]+\.(?:js|css))(")/g;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * @param vars values for `{{NAME}}` placeholders in the pages (operator and grievance contacts).
 *   An empty value shows as "not published yet".
 */
export function htmlPages(publicDir: string, live: boolean, vars: Record<string, string> = {}) {
  const hashes = new Map<string, string>();
  const hashOf = (file: string): string => {
    if (!live && hashes.has(file)) return hashes.get(file)!;
    let h = 'missing';
    try {
      h = createHash('sha256').update(readFileSync(path.join(publicDir, file))).digest('hex').slice(0, 10);
    } catch {
      /* referenced asset not found: leave a stable marker */
    }
    hashes.set(file, h);
    return h;
  };

  const render = (name: string): string =>
    readFileSync(path.join(publicDir, `${name}.html`), 'utf8')
      .replace(ASSET_REF, (_m, pre: string, file: string, post: string) => `${pre}/${file}?v=${hashOf(file)}${post}`)
      .replace(/\{\{([A-Z_]+)\}\}/g, (m, key: string) => {
        if (!(key in vars)) return m;
        const v = vars[key]!.trim();
        if (!v) return '<i class="unset">not published yet</i>';
        return key.endsWith('EMAIL') ? `<a href="mailto:${escapeHtml(v)}">${escapeHtml(v)}</a>` : escapeHtml(v);
      });

  const names = new Set(readdirSync(publicDir).filter((f) => f.endsWith('.html')).map((f) => f.slice(0, -5)));
  const cache = new Map<string, string>();
  const page = (name: string): string => {
    if (live) return render(name); // development: pick up edits immediately
    if (!cache.has(name)) cache.set(name, render(name));
    return cache.get(name)!;
  };

  /** Serves `/` and `/<page>` (and `/<page>.html`) from the rendered HTML. */
  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const p = req.path === '/' ? 'index' : req.path.slice(1).replace(/\.html$/, '');
    if (!names.has(p) || p === '404') return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(page(p));
  };

  const notFound = (_req: Request, res: Response): void => {
    res.status(404).setHeader('Cache-Control', 'no-cache');
    res.type('html').send(page('404'));
  };

  return { middleware, notFound };
}
