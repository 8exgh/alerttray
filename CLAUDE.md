# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

AlertTray is a notification management service built with CQRS (Command Query Responsibility Segregation) and Event Sourcing patterns. The system consists of three main components:

1. **nextjs_alerttray** - Next.js application with integrated backend, CQRS implementation, and secure API endpoints. Also an installable PWA ("PWA mode": iPhone home-screen app, Web Push notifications, `/inbox` history)
2. **background_processor** - Node.js application that polls for pending delivery tasks and sends them via APNS (push), Web Push (PWA), the phone-call-gateway (voice call, SMS) and SMTP (email)
3. **alerttray_ios** - Native iOS application that receives push notifications

## Architecture

- **CQRS Pattern**: Commands write events to user-specific SQLite databases, projections update read models
- **Event Sourcing**: All state changes are stored as events in write model databases
- **Database Structure**:
  - User Write Model: `nextjs_alerttray/data/users/{userId}/write.db` (events only)
  - System Database: `nextjs_alerttray/data/system/system.db` (users incl. contact details, sessions, API keys, device tokens)
  - Read Model: `nextjs_alerttray/data/read_model/read.db` (projected state, `delivery_tasks` queue)
- **Multi-channel delivery**: every notification fans out into one `delivery_tasks` row per (channel, recipient). Channels are `apns`, `webpush`, `call`, `sms`, `email` (and `emergency`, reserved for iPhone emergency alerts — iOS side in progress). Adding a channel to `CHANNELS` is enough: the read model rebuilds `delivery_tasks` once to widen its CHECK constraint (`widenDeliveryTaskChannels`).

## Development Commands

### Starting the System
```bash
# Terminal 1: Next.js application
cd nextjs_alerttray
npm install
npm run dev

# Terminal 2: Background processor  
cd background_processor
npm install
npm run dev

# Terminal 3: iOS app (in Xcode)
open alerttray_ios/AlertTray.xcodeproj
```

### Build Commands
```bash
# Next.js build
cd nextjs_alerttray
npm run build

# Background processor build
cd background_processor
npm run build
```

## Key Implementation Details

### Event Store Pattern
- Uses assertion functions for pre-condition checks: `assert(condition, "message")`
- Events have sequence numbers for ordering
- Projection engine runs on 1-second intervals
- Each user has a separate write model database

### API Security
- Public API uses API keys with format: `atk_{32_random_hex_chars}`
- Internal APIs use HMAC signatures for authentication
- API keys are SHA-256 hashed before storage
- A user may hold several active API keys; keys are revoked and re-enabled explicitly (`POST /api/api-keys/revoke|reactivate`, owner-scoped). Re-enabling makes the original secret valid again. (Before 2026-10-30, creating a key auto-revoked the user's other keys.)

### Severity → Channel Routing
Defined in one place: `nextjs_alerttray/lib/delivery/routing-policy.ts` (`SEVERITY_CHANNEL_POLICY`).
- `apns` and `webpush` are always on: one task per registered device token / PWA subscription, every severity.
- `critical`, `high` → APNS push + **phone call + SMS** (via phone-call-gateway). `critical` will additionally use iPhone emergency alerts once the iOS side lands (`emergency` channel, not routed yet).
- `medium`, `low` → APNS push + **email**.
- If a routed channel has no recipient configured (e.g. no phone number), it is skipped and `FALLBACK_CHANNEL` (`email`) is used instead. The push API response reports `channels` and `skippedChannels`.
- Users set their phone number / alert email on `/settings` (`GET|PUT /api/contact`). Phone numbers are stored in E.164.
- A push request may carry `recipients: { phoneNumber?, email? }` (validated by `parseRecipientOverrides`). When present it replaces the account holder's phone/email for that notification only — blank means "no recipient for that channel", never a fallback to the account holder. Device tokens are unaffected. Used by integrations that alert on behalf of their own users (StatusNest → site owner).

### PWA mode (Web Push)
- `app/manifest.ts` (standalone, `start_url: /inbox`), `public/sw.js` (push → `showNotification`, tap → `/inbox?n=<id>`, app badge = unread count), icons in `public/icons` (re-render with `node scripts/render-icons.mjs`).
- `app/inbox/page.tsx`: history, newest first, cursor paging (`GET /api/notifications?before=&limit=&unread=1`), read state (`POST /api/notifications/read` `{notificationId}` or `{all:true, upTo}`; the route waits for the projection, read-your-writes). Polls every 5 s and refreshes on SW messages.
- Browser side: `lib/pwa/push-client.ts`. iOS only allows push from the home-screen app and only after a tap, so a Safari tab shows "Add to Home Screen" steps. Every open re-sends the subscription (idempotent upsert).
- Server: `lib/web-push/subscriptions.ts` stores subscriptions in the system DB (`web_push_subscriptions`, unique endpoint, moves to whichever account subscribes; endpoint host allowlist against SSRF). The task recipient is the subscription JSON (+ `appOrigin`). `lib/web-push/vapid.ts` generates and persists the VAPID pair (`web_push_vapid`) unless `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` are set. The worker loads it from `GET /api/internal/web-push/vapid`.
- Routes: `GET /api/web-push/config`, `POST /api/web-push/subscribe|unsubscribe|test` (test = webpush-only notification, also listed in the inbox).
- Worker: `background_processor/src/web-push-client.ts` (`web-push` v3, CJS; v4 is ESM-only). The payload uses the Declarative Web Push shape (`web_push: 8030`, see `formatWebPushPayload`) and is capped at 3000 encoded bytes. 404/410 → `webPushSubscriptionExpired` in push-result → the subscription is deleted. 401/403 → the VAPID cache is reloaded.
- iOS revokes a subscription that receives a push without a notification being shown, so the SW always shows one.

### Notification Delivery Flow
1. External system calls `/api/notifications/push` with API key
2. Route resolves delivery targets from severity + the user's contact details/devices (`resolveDeliveryTargets`)
3. Command bus creates `NotificationPushedEvent` and one `DeliveryTaskScheduledEvent` per target
4. Projection engine writes `notifications` + `delivery_tasks` rows into the read model
5. Background processor polls `/api/internal/tasks` every 5 seconds (tasks are atomically moved to `processing`)
6. `DeliveryDispatcher` sends on the task's channel (APNS / gateway `/orchestrations` / gateway `/sms` / SMTP) and reports via `/api/internal/push-result` → `DeliveryTaskCompletedEvent` / `DeliveryTaskFailedEvent`
7. A notification is `delivered` when no tasks are pending/processing, `failed` only when every task failed
8. Tasks left in `processing` for 15 minutes without a result (processor crashed, or an out-of-date processor claimed them) are re-queued on the next poll by `QueryBus.reclaimStaleTasks`; after 3 attempts they are failed via `FailDeliveryTask`
9. The worker polls read-only IMAP every minute for structured permanent email bounces. `/api/internal/email-bounces` matches the original Message-ID and recipient and records an idempotent `EmailDeliveryBouncedEvent`. The projection changes the email task to failed and recomputes the notification outcome, preserving other successful channels and explicit read state. SMTP acceptance is provisional, and a late completion cannot undo a bounce. Qualifying recipient failures synchronously populate the system database's `email_suppressions` table before acknowledgement; workers check it before every SMTP send through the signed internal `/api/internal/email-suppressions/check` endpoint.

Legacy `PushTask*` events are still projected (as `channel: 'apns'`); an existing `push_tasks` table is migrated into `delivery_tasks` on first open and renamed `push_tasks_legacy`.

### External Services
- **phone-call-gateway** (`~/8Examples/phone-call-gateway`, live at `https://phone-gateway.fusenv.com`): Twilio-backed. Bearer auth with a per-client `pgw_…` key minted via the gateway admin (`POST /clients`). AlertTray's client is `alerttray` (number `+15878095774`); its key is the devops secret `ALERTTRAY_PHONE_GATEWAY_API_KEY`. SMS = `POST /sms {to, body}`. Calls = `POST /orchestrations {to, goal, openingLine, tools: []}` — an LLM voice agent reads the alert; we poll `GET /orchestrations/:id` until it ends. No idempotency key on the gateway, so never retry a task blindly. A call that `ended` but carries a `tts_failed` error (speech synthesis failed, callee heard silence) is reported as a failed delivery, not delivered.
- **Email**: nodemailer over Gmail SMTP (465) with `GMAIL_USER` / `GMAIL_APP_PASSWORD`, same as the other 8Examples services.
- **Do-not-email list**: explicit entries live in worker-only `background_processor/src/email-suppression.ts`, extended with `EMAIL_SUPPRESSION_LIST` (comma, semicolon or whitespace-separated addresses). Automatic entries persist in the system database's `email_suppressions` table and are checked through a signed internal API before every real send, without a stale allow-cache. Policy is `nextjs_alerttray/lib/delivery/email-failure-policy.ts`: only `5.1.1`, `5.1.2`, `5.1.3`, `5.1.6`, `5.1.10`, `5.2.1` suppress on the first failure. Other bounces suppress once they recur (`REPEATED_BOUNCE_POLICY`): 3 spread over ≥24 h, or >10 within any 24 h, last 30 days, timed by send time, one per task, history in the system database's `email_bounce_history`. Sender/message failures (`isSenderOrMessageFailure`: SPF/DKIM/DMARC/auth, bad sender, size, content) never count; temporary failures are never reported. `email_suppressions.reason` is `permanent_failure` / `repeated_bounces` / `bounce_burst`. Logic shared with the migration lives in `lib/delivery/email-suppression-store.ts` (must not import the connection module). Matched bounces and explicit SMTP `RCPT TO` rejections can add blocks; first creation of either table replays past failure events (an existing block list does not get hard blocks back that an operator removed). Blocks have no expiry and apply across users/workers. Matching ignores case and checks parsed SMTP recipients. Suppressed tasks fail terminally with `Email delivery unavailable`; a suppression-check outage fails without SMTP. The list and reasons stay out of client UI/public APIs. Deploy backend before worker; operator removal of automatic blocks is via the system database (delete from both `email_suppressions` and `email_bounce_history`).
- **Bounce monitoring**: `background_processor/src/email-bounce-monitor.ts` reuses Gmail credentials for TLS IMAP (disable with `EMAIL_BOUNCE_MONITOR=0`). Custom providers need `EMAIL_BOUNCE_IMAP_HOST`; optional `EMAIL_BOUNCE_IMAP_USER`, `EMAIL_BOUNCE_IMAP_PASSWORD`, `EMAIL_BOUNCE_IMAP_PORT`, `EMAIL_BOUNCE_MAILBOX`, `EMAIL_BOUNCE_RETURN_PATH`. Gmail return paths use the sending account. Cursor defaults to `$DATABASE_PATH/email-bounce-checkpoint.json` (`./data` fallback), overridden by `EMAIL_BOUNCE_CHECKPOINT_PATH`. Initial lookback is 30 days; subsequent polls follow UIDs without a time cutoff. Read model migration backfills `provider_message_id` from existing completion events and adds `bounced_at`. See README for limitations and the operator query. Deploy both backend and worker; no public bounce/suppression management UI or API.
- Set `DELIVERY_DRY_RUN=1` on the background processor to log instead of sending on every channel.

### Polling Intervals
- Frontend dashboard: 1-second polling
- PWA inbox: 5-second polling (plus instant refresh on push)
- Projection engine: 1-second intervals
- Background processor: 5-second intervals

## Critical Files and Locations

### Core CQRS Implementation
- `nextjs_alerttray/lib/cqrs/event-store.ts` - Event storage and retrieval
- `nextjs_alerttray/lib/cqrs/command-bus.ts` - Command handling and event generation
- `nextjs_alerttray/lib/cqrs/projection-engine.ts` - Event projection to read model
- `nextjs_alerttray/lib/cqrs/query-bus.ts` - Query handling from read model

### Delivery Routing
- `nextjs_alerttray/lib/delivery/routing-policy.ts` - Severity → channel policy, fallback, target resolution, phone/email validation
- `nextjs_alerttray/lib/infrastructure/users/contact-details.ts` - Phone number / alert email storage

### API Endpoints
- `nextjs_alerttray/app/api/notifications/push/route.ts` - Public notification API
- `nextjs_alerttray/app/api/contact/route.ts` - Current user's contact details (session auth)
- `nextjs_alerttray/app/api/internal/tasks/route.ts` - Internal task polling API
- `nextjs_alerttray/app/api/internal/push-result/route.ts` - Delivery result reporting (all channels)

### Background Processor
- `background_processor/src/index.ts` - Main process loop
- `background_processor/src/api-client.ts` - Internal API communication
- `background_processor/src/delivery-dispatcher.ts` - Picks the sender for a task's channel; `DELIVERY_DRY_RUN` support
- `background_processor/src/apns-client.ts` - Apple Push Notification Service client
- `background_processor/src/phone-gateway-client.ts` - phone-call-gateway client (SMS + voice call)
- `background_processor/src/email-client.ts` - SMTP (Gmail) client
- `background_processor/src/message-format.ts` - Per-channel wording (SMS text, call script, email subject/body)

## Environment Variables

### nextjs_alerttray/.env.local
```env
DATABASE_PATH=./data
SESSION_SECRET=<random-32-char-string>
BACKGROUND_PROCESSOR_API_KEY=<random-32-char-string>
```

### background_processor/.env
```env
ALERTTRAY_API_URL=http://localhost:3000
API_KEY=<same-as-BACKGROUND_PROCESSOR_API_KEY>
APNS_TEAM_ID=<apple-team-id>
APNS_KEY_ID=<apple-key-id>
APNS_BUNDLE_ID=com.example.alerttray
NODE_ENV=development

# Phone call + SMS (high/critical) via phone-call-gateway
PHONE_GATEWAY_URL=https://phone-gateway.fusenv.com
PHONE_GATEWAY_API_KEY=pgw_<client-key-minted-by-gateway-admin>
# PHONE_GATEWAY_VOICE=alloy            # optional TTS voice
# PHONE_GATEWAY_CALL_WAIT_MS=180000    # how long to wait for a call to finish

# Email (medium/low, and fallback) via Gmail SMTP
GMAIL_USER=<gmail-address>
GMAIL_APP_PASSWORD=<gmail-app-password>
# EMAIL_FROM="AlertTray <alerts@example.com>"   # defaults to AlertTray <GMAIL_USER>
# SMTP_HOST=smtp.gmail.com / SMTP_PORT=465      # override for a non-Gmail relay

# Log instead of sending on every channel (local dev)
# DELIVERY_DRY_RUN=1
```

Production values are injected by the devops repo workflow
(`devops/.github/workflows/deploy-alerttray_background_processor.yml`) as `-e` flags:
`PHONE_GATEWAY_URL`, `PHONE_GATEWAY_API_KEY` (secret `ALERTTRAY_PHONE_GATEWAY_API_KEY`),
`GMAIL_USER` / `GMAIL_APP_PASSWORD` (shared secrets `GMAIL_8EXAMPLES_*`).

## Testing Approach
- `npm run test:e2e` in nextjs_alerttray: Playwright with full Chromium (`channel: 'chromium'`; the headless shell denies notification permission). It builds, starts `next start` and the real worker against a temp `DATABASE_PATH`, and uses `e2e/fake-push-service.ts`, an HTTPS push service that decrypts RFC 8291 and verifies the VAPID JWT. The iPhone home-screen app is simulated by stubbing `navigator.standalone`/`PushManager`, and a decrypted payload is delivered into the real SW via CDP `ServiceWorker.deliverPushMessage`.
- `npm test` in both Node projects covers web push routing/subscriptions/VAPID/inbox paging/read state/payload size, SMTP suppression, MIME bounce parsing, read-only IMAP/retry/checkpoint behavior, historical message ID migration, authenticated bounce reporting, event deduplication and delivery outcome projections.
- Test authentication flow with user registration/login
- Test API key creation and usage
- Set a phone number via `PUT /api/contact` and push `high`/`critical` → expect `call` + `sms` tasks; push `medium`/`low` → expect `email`
- Push `high` with no phone number → expect `skippedChannels: ["call","sms"]` and an `email` fallback task
- Verify projection engine updates (`delivery_tasks` rows)
- Run the background processor with `DELIVERY_DRY_RUN=1` to exercise polling + result reporting without sending
- Verify APNS delivery (requires certificates), gateway calls/SMS (requires `PHONE_GATEWAY_API_KEY`), email (requires Gmail credentials)
