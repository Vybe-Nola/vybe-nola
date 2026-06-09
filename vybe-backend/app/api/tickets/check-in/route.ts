// app/api/tickets/check-in/route.ts
// POST { token }  — token is the QR payload: "ticketId.signature"
// Caller must be the event's promoter (door staff scan from the promoter dashboard).
//
// Returns: { result: "valid" | "already_used" | "invalid" | "unpaid" | "wrong_event" | "forbidden",
//            holder?, tier?, usedAt? }
//
// Double-scan prevention is handled by the check_in_ticket Postgres function,
// which row-locks the ticket — two doors scanning the same QR at the same
// moment can't both get "valid".

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin, supabaseForUser, verifyTicketToken } from "@/lib/clients";

export async function POST(req: NextRequest) {
  try {
    const auth = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!auth) return NextResponse.json({ result: "forbidden" }, { status: 401 });

    const sb = supabaseForUser(auth);
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return NextResponse.json({ result: "forbidden" }, { status: 401 });

    const { token, eventId } = await req.json();

    // 1 ── Verify HMAC signature before touching the DB
    const ticketId = verifyTicketToken(token);
    if (!ticketId) return NextResponse.json({ result: "invalid" });

    // 2 ── Confirm the scanner runs the door for this ticket's event
    const { data: ticket } = await supabaseAdmin
      .from("tickets")
      .select("event_id, events!inner(promoter_id)")
      .eq("id", ticketId)
      .single();

    if (!ticket) return NextResponse.json({ result: "invalid" });
    if (eventId && ticket.event_id !== eventId)
      return NextResponse.json({ result: "wrong_event" });
    if ((ticket.events as any).promoter_id !== user.id)
      return NextResponse.json({ result: "forbidden" }, { status: 403 });

    // 3 ── Atomic check-in
    const { data } = await supabaseAdmin.rpc("check_in_ticket", {
      p_ticket_id: ticketId,
      p_staff_id: user.id,
    });

    const row = data?.[0];
    return NextResponse.json({
      result: row?.result ?? "invalid",
      holder: row?.holder ?? null,
      tier: row?.tier_name ?? null,
      usedAt: row?.already_at ?? null,
    });
  } catch (err) {
    console.error("check-in error:", err);
    return NextResponse.json({ result: "invalid" }, { status: 500 });
  }
}

// GET /api/tickets/check-in?ticketId=...  → signed QR payload for the buyer's app
// (The buyer's "My Tickets" screen calls this to render the QR.)
export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!auth) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const sb = supabaseForUser(auth);
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const ticketId = req.nextUrl.searchParams.get("ticketId");
  if (!ticketId) return NextResponse.json({ error: "missing ticketId" }, { status: 400 });

  // RLS-respecting read: the user can only fetch tickets they own
  const { data: ticket } = await sb
    .from("tickets")
    .select("id")
    .eq("id", ticketId)
    .single();
  if (!ticket) return NextResponse.json({ error: "not found" }, { status: 404 });

  const { signTicket } = await import("@/lib/clients");
  return NextResponse.json({ qrPayload: signTicket(ticketId) });
}
