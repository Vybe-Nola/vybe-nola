// app/api/checkout/route.ts
// POST { tierId, quantity } → { url }  (Stripe-hosted checkout page)
//
// Flow:
//   1. Authenticate the buyer (Supabase JWT in Authorization header)
//   2. Atomically reserve inventory (Postgres row lock — no overselling)
//   3. Create a pending order
//   4. Create a Stripe Checkout Session:
//        - destination charge → promoter's Connect account gets the money
//        - application_fee_amount → VYBE's cut, automatically
//   5. Webhook later flips the order to paid + mints tickets,
//      or releases inventory if the session expires.

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin, supabaseForUser, stripe, feeFor } from "@/lib/clients";

export async function POST(req: NextRequest) {
  try {
    // 1 ── Auth
    const token = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!token) return NextResponse.json({ error: "Sign in to buy tickets" }, { status: 401 });

    const sb = supabaseForUser(token);
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return NextResponse.json({ error: "Invalid session" }, { status: 401 });

    const { tierId, quantity } = await req.json();
    const qty = Math.min(Math.max(parseInt(quantity) || 1, 1), 10);

    // 2 ── Load tier + event + promoter (service role: we need full rows)
    const { data: tier } = await supabaseAdmin
      .from("ticket_tiers")
      .select("*, events!inner(id, title, status, starts_at, promoter_id, profiles!events_promoter_id_fkey(stripe_connect_id, stripe_connect_ready))")
      .eq("id", tierId)
      .single();

    if (!tier) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    const event = tier.events;
    if (event.status !== "live")
      return NextResponse.json({ error: "This event isn't on sale" }, { status: 400 });

    const promoter = event.profiles;
    if (!promoter?.stripe_connect_ready)
      return NextResponse.json(
        { error: "This host hasn't finished payout setup yet" },
        { status: 400 }
      );

    // 3 ── Atomically reserve inventory
    const { data: reserved } = await supabaseAdmin.rpc("reserve_tickets", {
      p_tier_id: tierId,
      p_qty: qty,
    });
    if (!reserved)
      return NextResponse.json({ error: "Sold out or sales ended" }, { status: 409 });

    const subtotal = tier.price_cents * qty;
    const fee = feeFor(subtotal);
    const total = subtotal + fee;

    // 4 ── Pending order
    const { data: order, error: orderErr } = await supabaseAdmin
      .from("orders")
      .insert({
        buyer_id: user.id,
        event_id: event.id,
        tier_id: tierId,
        quantity: qty,
        subtotal_cents: subtotal,
        fee_cents: fee,
        total_cents: total,
        status: "pending",
      })
      .select()
      .single();

    if (orderErr) {
      // Roll the inventory back if we couldn't record the order
      await supabaseAdmin.rpc("release_tickets", { p_tier_id: tierId, p_qty: qty });
      throw orderErr;
    }

    // ── Free tickets: no Stripe needed, mint immediately
    if (total === 0) {
      await supabaseAdmin.from("orders").update({ status: "paid" }).eq("id", order.id);
      const rows = Array.from({ length: qty }, () => ({
        order_id: order.id,
        event_id: event.id,
        tier_id: tierId,
        holder_name: user.user_metadata?.display_name ?? user.email ?? "Guest",
      }));
      await supabaseAdmin.from("tickets").insert(rows);
      return NextResponse.json({ url: `${process.env.APP_URL}/tickets?order=${order.id}` });
    }

    // 5 ── Stripe Checkout Session (destination charge to promoter)
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: user.email ?? undefined,
      line_items: [
        {
          quantity: qty,
          price_data: {
            currency: "usd",
            unit_amount: tier.price_cents,
            product_data: {
              name: `${event.title} — ${tier.name}`,
              description: `VYBE ticket · ${new Date(event.starts_at).toLocaleDateString()}`,
            },
          },
        },
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: fee,
            product_data: { name: "Service fee" },
          },
        },
      ],
      payment_intent_data: {
        application_fee_amount: fee, // VYBE keeps the fee
        transfer_data: { destination: promoter.stripe_connect_id }, // promoter gets the rest
      },
      metadata: { order_id: order.id, tier_id: tierId, quantity: String(qty) },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60, // 30-min hold on inventory
      success_url: `${process.env.APP_URL}/tickets?order=${order.id}`,
      cancel_url: `${process.env.APP_URL}/events/${event.id}`,
    });

    await supabaseAdmin
      .from("orders")
      .update({ stripe_checkout_session_id: session.id })
      .eq("id", order.id);

    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error("checkout error:", err);
    return NextResponse.json({ error: "Checkout failed — try again" }, { status: 500 });
  }
}
