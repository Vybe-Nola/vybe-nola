# VYBE Backend — Launch Guide

From zero to selling real tickets. Total setup time: one focused weekend.
Monthly cost at launch: **$0–25** (Supabase free tier + Vercel free tier; Stripe only takes a cut of sales).

---

## What's in this repo

```
vybe-backend/
├── supabase/migrations/001_initial_schema.sql   ← entire database + security
├── app/api/
│   ├── checkout/route.ts          ← creates Stripe checkout, holds inventory
│   ├── webhooks/stripe/route.ts   ← mints tickets on payment (source of truth)
│   ├── tickets/check-in/route.ts  ← QR validation + atomic door check-in
│   └── connect/route.ts           ← promoter payout onboarding
├── lib/clients.ts                 ← Supabase/Stripe clients + QR signing
└── .env.example                   ← every key you need, annotated
```

The architecture in one sentence: **Supabase handles auth, data, storage, and
security policies; these four API routes handle the only things that must
never be trusted to a browser — money and door entry.**

---

## Step 1 — Supabase (≈30 min)

1. Create a project at supabase.com (free tier is fine for launch).
2. SQL Editor → paste the entire contents of `001_initial_schema.sql` → Run.
3. Authentication → Providers: enable **Email** and **Phone** (nightlife users
   prefer phone OTP — Supabase uses Twilio under the hood, add those keys when ready).
4. Copy from Project Settings → API: the **URL**, **anon key**, **service_role key**.

What you just got for free: signup/login, a full relational database with
row-level security (users literally cannot query data that isn't theirs),
flyer image storage with a CDN, and realtime subscriptions for later
(live "going" counters).

## Step 2 — Stripe (≈45 min)

1. Create an account at stripe.com → stay in **Test mode**.
2. Enable **Connect** (Settings → Connect) → choose **Express** accounts.
   Express = Stripe hosts the promoter onboarding (ID verification, bank
   account) so you never touch sensitive data.
3. Developers → API keys → copy the **secret key**.
4. Developers → Webhooks → Add endpoint:
   - URL: `https://YOUR-APP.vercel.app/api/webhooks/stripe`
   - Events: `checkout.session.completed`, `checkout.session.expired`, `charge.refunded`
   - Copy the **signing secret** (whsec_...).

How the money flows on every sale:
```
Buyer pays $27.50 ($25 ticket + $2.50 VYBE fee)
  └─ Stripe takes ~2.9% + 30¢ processing
  └─ $2.50 application fee → VYBE's balance
  └─ remainder → promoter's Connect account → their bank (2-day rolling)
```
You never hold promoter money. No money-transmitter license issues, no
manual payouts, no spreadsheets.

## Step 3 — Deploy (≈30 min)

1. Create a Next.js app, drop these files in, push to GitHub.
2. Import to Vercel → add every variable from `.env.example`.
3. Generate the QR secret: `openssl rand -base64 32`.
4. Deploy. Point the Stripe webhook at the deployed URL.

Local dev: `stripe listen --forward-to localhost:3000/api/webhooks/stripe`
gives you a local webhook secret and replays events.

## Step 4 — Wire the frontend (≈1 day)

The v2 frontend you have maps almost 1:1:

| Frontend action          | Replace mock with                                      |
|--------------------------|--------------------------------------------------------|
| Event feed               | `supabase.from('events').select('*, ticket_tiers(*), event_tables(*), profiles(*)').eq('status','live').order('starts_at')` |
| Buy tickets              | `POST /api/checkout` → redirect to returned `url`      |
| My Tickets               | `supabase.from('tickets').select('*, orders(*), events(*)')` (RLS scopes to the user) |
| QR display               | `GET /api/tickets/check-in?ticketId=...` → render `qrPayload` with the `qrcode` npm package |
| Door scanner             | `POST /api/tickets/check-in` with the scanned string   |
| Reserve table            | `supabase.from('table_reservations').insert(...)` (RLS allows it) |
| Submit event             | `supabase.from('events').insert({...status:'pending'})` |
| Follow / save / RSVP     | direct Supabase inserts — RLS handles permissions      |
| Promoter payout setup    | `POST /api/connect` → redirect to returned `url`       |

The QR scanner for door staff: use the `html5-qrcode` npm package in a
`/scan` page — camera in any phone browser, no app install for staff.

## Step 5 — Test the full loop before any real event

1. Sign up as a test promoter → complete Connect onboarding
   (Stripe test mode accepts fake SSN `000-00-0000`, any test bank).
2. Create an event → flip it to `live` in the Supabase table editor
   (your admin panel comes later; you ARE the admin panel for the first month).
3. Sign up as a test buyer → buy with card `4242 4242 4242 4242`.
4. Confirm the ticket appears in My Tickets with a QR.
5. As the promoter, scan it → green. Scan again → "already used." 
6. Check Stripe dashboard: fee in your balance, rest in the promoter's.

When that loop works end-to-end, you have a real ticketing company.

---

## Honest notes from your co-founder

**What's deliberately NOT here yet** (don't build until you need it):
- Admin approval UI — use the Supabase table editor; you'll approve maybe
  2 events a day for the first month. Build the panel when it hurts.
- Email confirmations — Stripe's receipt covers payment; add Resend
  (free tier, ~20 lines) for branded ticket emails in week 2.
- Push notifications, referral links, analytics — Phase 2, per the roadmap.

**Legal/ops checklist before the first paid event** (not code, but real):
- Form the LLC before money moves through Stripe.
- Terms of Service + refund policy page (refund disputes WILL happen —
  decide the policy now: e.g., refundable until 24h before doors).
- Stripe will ask for your EIN and business details to activate live mode.

**The two security rules this codebase lives by:**
1. Tickets are minted ONLY by the Stripe webhook. The client never says "paid."
2. The service-role key never leaves the server. RLS protects everything else.
