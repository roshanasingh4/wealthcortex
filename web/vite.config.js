import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API the dev server proxies to. Override with WC_API_URL when the server
// runs somewhere other than the default port.
const apiTarget = process.env.WC_API_URL || 'http://localhost:4000';

// Libraries that change far less often than the application are built into chunks of
// their own, so a release that only touches screens leaves them in the browser's cache,
// and the sign-in page fetches only the ones it uses (it needs neither the charts nor
// most of the icons). The application behind the sign-in is split off in src/App.jsx.
const vendorGroups = [
  { name: 'vendor-react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 40 },
  { name: 'vendor-router', test: /[\\/]node_modules[\\/](react-router|react-router-dom|@remix-run[\\/]router|cookie|set-cookie-parser)[\\/]/, priority: 30 },
  { name: 'vendor-query', test: /[\\/]node_modules[\\/]@tanstack[\\/]/, priority: 30 },
  { name: 'vendor-icons', test: /[\\/]node_modules[\\/]lucide-react[\\/]/, priority: 30 },
  // recharts and what only it brings in (d3, the redux toolkit it is built on, and so on).
  { name: 'vendor-charts', test: /[\\/]node_modules[\\/](recharts|d3-[^\\/]+|internmap|victory-vendor|decimal\.js-light|eventemitter3|es-toolkit|immer|redux|redux-thunk|@reduxjs[\\/]toolkit|reselect|react-redux|use-sync-external-store|tiny-invariant|clsx|react-is)[\\/]/, priority: 20 },
];

// The Content-Security-Policy of the built app. It is written into dist/index.html as a
// <meta> tag at build time only: the dev server needs inline scripts and a websocket for
// hot reload, so development runs without it. Serve the same policy as a response header in
// production as well (web/README.md, "Content-Security-Policy"): `frame-ancestors` only
// works as a header, which is why it is not in the tag.
//   script-src 'self'            no inline scripts and no eval (the theme script is /theme.js)
//   style-src 'unsafe-inline'    React inline styles and the charts set style attributes
//   img-src / font-src data:     the favicon and small assets the build inlines
//   connect-src 'self'           the API is same-origin under /api
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const cspMeta = () => ({
  name: 'wc-csp-meta',
  apply: 'build',
  transformIndexHtml: () => [
    { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY }, injectTo: 'head-prepend' },
    { tag: 'meta', attrs: { name: 'referrer', content: 'no-referrer' }, injectTo: 'head-prepend' },
  ],
});

export default defineConfig({
  plugins: [react(), cspMeta()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: { groups: vendorGroups },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.js'],
    css: false,
    restoreMocks: true,
  },
});
