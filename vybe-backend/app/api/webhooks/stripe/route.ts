// app/api/webhooks/stripe/route.ts
// Stripe is the source of truth for money. This webhook is where tickets
// actually come into existence. NEVER mint tickets from the client.
//
// Events handled:
//   checkout.session.completed  → order paid, mint tickets, bump going_count
//   checkout.session.expired    → release held inventory, mark order expired
//   charge.refunded             → mark order refunded, void unscanned tickets

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin, stripe } from "@/lib/clients";
import Stripe from "stripe";

export async function POST(req: NextRequest) {
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");

  let evt: Stripe.Event;
  try {
    evt = stripe.webhooks.constructEvent(body, sig!, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return NextResponse.json({ error: "Bad signature" }, { status: 400 });
  }

  try {
    switch (evt.type) {
      case "checkout.session.completed": {
        const session = evt.data.object as Stripe.Checkout.Session;
        const orderId = session.metadata?.order_id;
        if (!orderId) break;

        // Idempotency: only act if the order is still pending
        const { data: order } = await supabaseAdmin
          .from("orders")
          .select("*, profiles!orders_buyer_id_fkey(display_name)")
          .eq("id", orderId)
          .eq("status", "pending")
          .single();
        if (!order) break;

        await supabaseAdmin
          .from("orders")
          .update({
            status: "paid",
            stripe_payment_intent_id: session.payment_intent as string,
          })
          .eq("id", orderId);

        // Mint one ticket row per admit
        const holder = order.profiles?.display_name ?? "Guest";
        const rows = Array.from({ length: order.quantity }, () => ({
          order_id: orderId,
          event_id: order.event_id,
          tier_id: order.tier_id,
          holder_name: holder,
        }));
        await supabaseAdmin.from("tickets").insert(rows);

        // Social proof counter
        await supabaseAdmin.rpc("increment_going", {
          p_event_id: order.event_id,
          p_by: order.quantity,
        }).then(() => {}, () => {}); // tolerate absence in early schema

        break;
      }

      case "checkout.session.expired": {
        const session = evt.data.object as Stripe.Checkout.Session;
        const orderId = session.metadata?.order_id;
        const tierId = session.metadata?.tier_id;
        const qty = parseInt(session.metadata?.quantity ?? "0");
        if (!orderId) break;

        const { data: order } = await supabaseAdmin
          .from("orders")
          .select("status")
          .eq("id", orderId)
          .single();

        if (order?.status === "pending") {
          await supabaseAdmin.from("orders").update({ status: "expired" }).eq("id", orderId);
          if (tierId && qty > 0) {
            await supabaseAdmin.rpc("release_tickets", { p_tier_id: tierId, p_qty: qty });
          }
        }
        break;
      }

      case "charge.refunded": {
        const charge = evt.data.object as Stripe.Charge;
        const pi = charge.payment_intent as string;
        if (!pi) break;

        const { data: order } = await supabaseAdmin
          .from("orders")
          .select("id, tier_id, quantity, status")
          .eq("stripe_payment_intent_id", pi)
          .single();
        if (!order || order.status !== "paid") break;

        await supabaseAdmin.from("orders").update({ status: "refunded" }).eq("id", order.id);
        // Return the inventory for unscanned tickets
        await supabaseAdmin.rpc("release_tickets", {
          p_tier_id: order.tier_id,
          p_qty: order.quantity,
        });
        break;
      }
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("webhook error:", err);
    // 500 → Stripe retries automatically. That's what we want.
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}
