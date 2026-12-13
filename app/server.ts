import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadUser } from './server/auth.js';
import { router, apiV1 } from './server/routes.js';
import { mcpHttpHandler } from './server/mcpServer.js';
import { mcpOAuthAdminRouter, mcpOAuthRouter, requireMcpAuth } from './server/mcpOAuth.js';
import { runSeed } from './server/seed.js';
import { getSetting } from './server/db.js';
import { backfillBand } from './server/band.js';
import { refreshAllPrivate } from './server/showPrivacy.js';
import {
  backfillMemberPayments, backfillSupplierPayments, pruneOrphanPayments, repriceOpenPaymentsForVat,
} from './server/supplierPayments.js';
import { backfillSupplierAliases } from './server/supplierNames.js';
import { seedBuiltinTemplates } from './server/quotes.js';
import { publicQuoteRouter } from './server/publicQuotes.js';
import { publicBoardRouter, showBoardRouter } from './server/showBoardRoutes.js';
import { publicCampaignTaskRouter, startReminderScheduler } from './server/campaignTasks.js';
import { notificationsRouter, startNotificationScheduler } from './server/notifications.js';
import { startNightlySync } from './server/nightlySync.js';
import { scheduleDailyTicketSearch } from './server/ticketFinder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === 'production';
const port = parseInt(process.env.PORT || '3000');

runSeed();
// Links every show to its expense row and refreshes the derived columns. Idempotent, so it
// also picks up shows a previous version's calendar sync created without one.
backfillBand();
// Which shows are private follows from the quotes and the calendar; worked out once on boot so a
// database from before the flag existed starts out right.
refreshAllPrivate();
// Gives every cost line already marked שולם the payment row it never had. Runs after the
// backfill above, which is what guarantees each show has an expense row to read the fees from.
backfillSupplierPayments();
// And the members' shares of every show already settled with them: their invoices are owed
// to the books exactly as a supplier's are, and were the larger half nobody was counting.
backfillMemberPayments();
// Members already registered as מורשה: their open payments gain the מע"מ their invoices carry.
repriceOpenPaymentsForVat();
// Cheap, and a payment covering nothing would otherwise sit in the queue for ever.
pruneOrphanPayments();
// Moves the invoice names off the supplier's free-text column into the table that can be
// edited from the screen that notices one is missing.
backfillSupplierAliases();
// the built-in quote, as the template a new quote starts from, and its Eilat versions. Each
// once: a band that deletes one has chosen to, and «תבניות» adds it back on request.
seedBuiltinTemplates();

const app = express();
// A new ad's image comes up as base64 inside JSON, so that one route takes a larger body.
app.use('/api/band/meta/images', express.json({ limit: '12mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(loadUser);

app.use('/api/v1', apiV1);
// A client's quote link: no login, the token is the credential (see server/publicQuotes.ts).
// Mounted ahead of /api so none of the logged-in routes ever sees it.
app.use('/api/public/quotes', publicQuoteRouter);
// The show boards' links — friends' and the band's — also open with no login (server/showBoard.ts).
app.use('/api/public/boards', publicBoardRouter);
app.use('/api/show-board', showBoardRouter);
// The «בוצע» link in a campaign-task reminder: the token closes that one task and nothing else.
// urlencoded for the page's one-button form, which posts no fields but is still a form post.
app.use('/api/public/campaign-tasks', express.urlencoded({ extended: false }), publicCampaignTaskRouter);
// Push notifications: devices, preferences, and the preview of what is due (all logged-in).
app.use('/api/notifications', notificationsRouter);
// Owner-only list and revoke of the Claude connections signed in through OAuth (server/mcpOAuth.ts).
app.use('/api', mcpOAuthAdminRouter);
app.use('/api', router);

// The page a client's link opens. Kept out of search engines, and it passes its own address on
// to nobody, since that address is the key to the quote.
app.use(['/q', '/board', '/crew'], (_req, res, next) => {
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
});

// MCP endpoint, for AI agents (Claude Desktop and anything else that speaks MCP).
// Authenticated either with the same X-API-Key mechanism as /api/v1 — a key created in
// Settings → מפתחות API — or with an OAuth token, which is how claude.ai's custom connectors sign
// in when all they are given is this address (server/mcpOAuth.ts: discovery, registration, the
// owner's approval page and the token endpoint). An API key reads only; an OAuth
// token can also use the narrow edit tools when the owner approved it for editing (mcp:write).
// Mounted here rather than inside the API routers because it speaks JSON-RPC, not REST.
app.use(mcpOAuthRouter);
app.all('/mcp', requireMcpAuth, mcpHttpHandler);

// The web-app manifest, built per request so the home-screen icon carries the name chosen in
// Settings → כללי. Served ahead of the static files and the Vite middleware alike.
app.get('/manifest.webmanifest', (_req, res) => {
  const name = getSetting('app_name', 'Account Manager');
  res.type('application/manifest+json').set('Cache-Control', 'no-cache').send(JSON.stringify({
    name,
    short_name: name,
    lang: 'he',
    dir: 'rtl',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#f6f5fa',
    theme_color: '#4f46e5',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }));
});
// The service worker must never be served stale, or a fix to it waits a day to reach phones.
app.get('/sw.js', (_req, res, next) => { res.set('Cache-Control', 'no-cache'); next(); });

async function start() {
  if (isProd) {
    const dist = path.join(__dirname, 'dist');
    app.use(express.static(dist));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  }
  app.listen(port, () => console.log(`Account Manager running on http://localhost:${port}`));
  // Campaign-task reminders by email. Does nothing until SMTP_USER/SMTP_PASS are set.
  startReminderScheduler();
  // Push notifications to the home-screen app. Sends only to users who turned them on.
  startNotificationScheduler();
  // Morning, Google Calendar and Meta pulled every night at 03:00 Israel time (Settings → חיבורים).
  startNightlySync();
  // Each show's sale page, looked for once a day on the pages set as ticket sources.
  scheduleDailyTicketSearch();
}

start();
