// app/api/connect/route.ts
// POST → { url }   Creates/continues Stripe Connect onboarding for a promoter.
// The promoter dashboard shows "Set up payouts" until stripe_connect_ready = true.

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin, supabaseForUser, stripe } from "@/lib/clients";

export async function POST(req: NextRequest) {
  try {
    const auth = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const sb = supabaseForUser(auth);
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("stripe_connect_id")
      .eq("id", user.id)
      .single();

    // Create the Express account once, reuse it on subsequent visits
    let accountId = profile?.stripe_connect_id;
    if (!accountId) {
      const account = await stripe.accounts.create({
        type: "express",
        email: user.email ?? undefined,
        capabilities: { transfers: { requested: true } },
        business_profile: { product_description: "Event tickets via VYBE" },
        metadata: { vybe_user_id: user.id },
      });
      accountId = account.id;
      await supabaseAdmin
        .from("profiles")
        .update({ stripe_connect_id: accountId, role: "promoter" })
        .eq("id", user.id);
    }

    const link = await stripe.accountLinks.create({
      account: accountId,
      type: "account_onboarding",
      refresh_url: `${process.env.APP_URL}/dashboard/payouts?refresh=1`,
      return_url: `${process.env.APP_URL}/api/connect/complete?account=${accountId}`,
    });

    return NextResponse.json({ url: link.url });
  } catch (err) {
    console.error("connect error:", err);
    return NextResponse.json({ error: "Could not start payout setup" }, { status: 500 });
  }
}

// GET /api/connect?complete=1&account=acct_xxx
// Stripe redirects here when onboarding finishes; verify and flip the flag.
export async function GET(req: NextRequest) {
  const accountId = req.nextUrl.searchParams.get("account");
  if (!accountId) return NextResponse.redirect(`${process.env.APP_URL}/dashboard`);

  const account = await stripe.accounts.retrieve(accountId);
  if (account.charges_enabled && account.payouts_enabled) {
    await supabaseAdmin
      .from("profiles")
      .update({ stripe_connect_ready: true })
      .eq("stripe_connect_id", accountId);
  }
  return NextResponse.redirect(`${process.env.APP_URL}/dashboard/payouts?done=1`);
}
