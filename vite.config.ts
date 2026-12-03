import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig(() => {
  // VCR serves the application at the domain root. Keep this configurable so
  // an alternate host can still provide a sub-path when building locally.
  // See src/utils/assetUrl.ts for scenario-authored "/assets/..." paths.
  const base = process.env.VITE_BASE_PATH || '/'

  return {
    base,
    // Local short-link testing: run `SHARE_STORE_PATH=/tmp/shares.json npm start`
    // (port 3000) next to `npm run dev`. Without it the proxy fails, the share
    // POST errors and "Copy share link" falls back to the long #flow= link.
    server: {
      proxy: {
        '/api/share': `http://127.0.0.1:${process.env.SHARE_API_PORT || 3000}`,
        // Live RCS diagnostics, sessions, and logs. Without this, Vite serves index.html for these paths.
        '/api/live': `http://127.0.0.1:${process.env.SHARE_API_PORT || 3000}`,
        // Hosted payment checkouts. Local runs need PAYMENT_STORE_PATH set on the server (see docs/SCENARIO_AUTHORING_GUIDE.md).
        '/api/payments': `http://127.0.0.1:${process.env.SHARE_API_PORT || 3000}`,
        '/pay/': `http://127.0.0.1:${process.env.SHARE_API_PORT || 3000}`,
      },
    },
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        base,
        includeAssets: ['favicon.ico'],
        manifest: {
          name: 'IM Flow Builder',
          short_name: 'IM Flow Builder',
          description:
            'Interactive, browser-only prototyping tool for conversational business messaging journeys (RCS, WhatsApp Business).',
          theme_color: '#0f172a',
          background_color: '#f8fafc',
          display: 'standalone',
          start_url: base,
          scope: base,
          icons: [
            { src: 'pwa-icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: 'pwa-icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: 'pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        workbox: {
          // Everything the app needs is already bundled at build time, so a
          // simple precache-all strategy is enough for full offline use —
          // no runtime network dependency to design around. jpg/jpeg was
          // missing here until a real (non-placeholder) photo asset was
          // added — a real bug: that asset was silently excluded from
          // offline precaching (and, separately, from Workbox's precache
          // manifest checks entirely, which is exactly how a mislabeled
          // PNG saved as ".jpg" went unnoticed until it broke image
          // loading — fixed alongside this by renaming the file to match
          // its real content).
          globPatterns: ['**/*.{js,css,html,svg,png,jpg,jpeg,ico,woff2}'],
          // Workbox's default cap (2 MiB) is too small for a real
          // marketing photo (the Beerlao event promo is ~2.5 MB) — raised
          // with headroom for future real assets, not tuned to one file.
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          // index.html stays out of the precache. A precached copy would answer a visit to /index.html
          // without the server's SSO gate (server/auth.ts).
          globIgnores: ['**/node_modules/**/*', '**/index.html'],
          // No precache navigation fallback. Every page load goes to the server first, so the SSO gate runs.
          // The cached page is used only when the network request fails (offline).
          navigateFallback: undefined,
          runtimeCaching: [
            {
              // SSO routes (/auth/, /api/) and hosted checkout pages (/pay/) always go straight to the network, never the cache.
              urlPattern: ({ request, url }) => request.mode === 'navigate' && !/^\/(auth|api|pay)\//.test(url.pathname),
              handler: 'NetworkFirst',
              options: {
                cacheName: 'pages',
                // Cache only 200 responses. The default would also store the 302 to sign-in as an opaque response.
                cacheableResponse: { statuses: [200] },
              },
            },
          ],
        },
      }),
    ],
  }
})
