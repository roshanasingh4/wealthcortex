// Serving the built web app (web/dist) from the API process, so that one container on one origin is the whole
// product. Off unless WEB_DIST points at a build: `npm run dev` keeps using the Vite dev server.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

/**
 * The policy of the web app as a response header. It is the policy that `npm run build -w web` writes into
 * index.html as a <meta> tag (CONTENT_SECURITY_POLICY in web/vite.config.js; a test keeps the two in step) plus
 * frame-ancestors, which browsers honour only as a header.
 */
export const WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const isApiPath = (p) => /^\/api(\/|$)/i.test(p);

/** Why `dir` cannot be served as the web app, or null. */
export function webDistProblem(dir) {
  if (!dir) return 'WEB_DIST is not set';
  if (!path.isAbsolute(dir)) return `WEB_DIST must be an absolute path (got "${dir}")`;
  if (!fs.existsSync(path.join(dir, 'index.html'))) return `WEB_DIST has no index.html (${dir}). Build the web app first: npm run build -w web`;
  return null;
}

/**
 * Mount the web app on an Express app. Call it after the /api routers and before the final 404 handler.
 *  - /assets/* are content-hashed by the build: cached for a year, immutable.
 *  - index.html and the other unhashed files are revalidated on every load, so a release is picked up at once.
 *  - Any other GET for a page (no file extension, a browser asking for HTML) gets index.html: the client-side
 *    router owns those paths. /api and everything under it is never answered here.
 * The API's own headers (lib/security.js) stay; only the two that would break a page are replaced: the
 * deny-all, sandboxed Content-Security-Policy and `no-store`.
 */
export function serveWebApp(app, dir) {
  const problem = webDistProblem(dir);
  if (problem) throw new Error(problem);
  const indexFile = path.join(dir, 'index.html');

  const pageHeaders = (res, cacheControl) => {
    res.set('Content-Security-Policy', WEB_CONTENT_SECURITY_POLICY);
    res.set('Cache-Control', cacheControl);
    res.removeHeader('Pragma');
  };

  const files = express.static(dir, {
    index: false,
    redirect: false,
    dotfiles: 'ignore',
    fallthrough: true,
    setHeaders(res, filePath) {
      const hashed = path.relative(dir, filePath).split(path.sep)[0] === 'assets';
      pageHeaders(res, hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });

  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isApiPath(req.path)) return next();
    files(req, res, next);
  });

  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isApiPath(req.path)) return next();
    // A missing file (something with an extension) is a 404, not the app: otherwise a wrong script URL would
    // come back as HTML with status 200.
    // Nor is anything that starts with a dot (/.env, /.git/config): scanners ask for those, and a 200 misleads them.
    if (path.extname(req.path) || /\/\./.test(req.path) || !req.accepts('html')) return next();
    pageHeaders(res, 'no-cache');
    res.sendFile(indexFile, (err) => { if (err) next(err); });
  });
}
