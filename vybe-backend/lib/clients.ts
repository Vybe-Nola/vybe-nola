// lib/clients.ts — shared server-side clients + QR signing
import { createClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import crypto from "crypto";

// ─── Supabase ────────────────────────────────────────────────────────────────
// Service-role client: bypasses RLS. ONLY use server-side, NEVER ship to browser.
export const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } }
);

// Per-request client that respects RLS, authenticated as the caller.
export function supabaseForUser(accessToken: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false },
    }
  );
}

// ─── Stripe ──────────────────────────────────────────────────────────────────
export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2024-06-20",
});

// VYBE platform fee: 10% of face value (adjust as your pricing evolves)
export const PLATFORM_FEE_BPS = 1000; // basis points: 1000 = 10%
export const feeFor = (subtotalCents: number) =>
  Math.round((subtotalCents * PLATFORM_FEE_BPS) / 10000);

// ─── QR tokens ───────────────────────────────────────────────────────────────
// QR payload = `${ticketId}.${hmac}` — the scanner verifies the signature
// BEFORE hitting the database, so junk scans are rejected for free.
const QR_SECRET = process.env.QR_SIGNING_SECRET!;

export function signTicket(ticketId: string): string {
  const sig = crypto
    .createHmac("sha256", QR_SECRET)
    .update(ticketId)
    .digest("base64url")
    .slice(0, 24);
  return `${ticketId}.${sig}`;
}

export function verifyTicketToken(token: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const ticketId = token.slice(0, dot);
  const expected = signTicket(ticketId);
  // Constant-time compare prevents timing attacks
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return ticketId;
}
