import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from "obscenity";
import { dartsAllowed, isDartValue, MAX_DARTS } from "@/app/play/darts";

// The dart leaderboard. Visitors do not sign in; the browser sends a random id
// it keeps for itself, a name, and the darts it threw. The table is closed to
// the publishable key: this route goes through two database functions
// (supabase/migrations), which check the round again themselves. The wording
// of names and messages is only checked here.

export const dynamic = "force-dynamic";

// The project, and its publishable key from the site's settings (DARTS_SUPABASE_KEY).
// DARTS_SUPABASE_URL points it at another project.
const PROJECT = process.env.DARTS_SUPABASE_URL || "https://iwdwthyazypkxxefctlx.supabase.co";
const KEY = process.env.DARTS_SUPABASE_KEY?.trim() || "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9 _-]{2,12}$/;

const matcher = new RegExpMatcher({ ...englishDataset.build(), ...englishRecommendedTransformers });

function db() {
  if (!KEY) return null;
  return createClient(PROJECT, KEY, { auth: { persistSession: false } });
}

/** A name fit to show to everyone, or null. */
function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim();
  if (!NAME.test(name)) return null;
  // also check it with the separators taken out, so "f_u-c k" does not get through
  if (matcher.hasMatch(name) || matcher.hasMatch(name.replace(/[ _-]/g, ""))) return null;
  return name;
}

/** An optional line to go with the score: plain text, one line, clean. */
function cleanMessage(raw: unknown): string | null | false {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return false;
  // no control characters or angle brackets; it is only ever shown as text
  const text = raw.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length > 60 || /https?:|www\./i.test(text)) return false;
  if (matcher.hasMatch(text) || matcher.hasMatch(text.replace(/[^\p{L}\p{N}]/gu, ""))) return false;
  return text;
}

async function top(client: NonNullable<ReturnType<typeof db>>) {
  const { data, error } = await client.rpc("darts_top");
  if (error) throw error;
  return (data ?? []) as { name: string; score: number; message: string | null }[];
}

export async function GET() {
  const client = db();
  if (!client) return NextResponse.json({ enabled: false, scores: [], why: "DARTS_SUPABASE_KEY is not set" });
  try {
    return NextResponse.json({ enabled: true, scores: await top(client) });
  } catch (e) {
    // `why` says what is wrong when the board is off: usually that the migration has not been run
    const err = e as { code?: string; message?: string };
    return NextResponse.json({
      enabled: false,
      scores: [],
      why: `database: ${err.code ?? ""} ${err.message ?? "error"}`.slice(0, 160),
      project: PROJECT.replace(/^https?:\/\//, "").slice(0, 60),
    });
  }
}

export async function POST(req: Request) {
  const client = db();
  if (!client) return NextResponse.json({ error: "The leaderboard is not set up yet." }, { status: 503 });

  let body: { visitor?: unknown; name?: unknown; message?: unknown; hits?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }

  const visitor = typeof body.visitor === "string" && UUID.test(body.visitor) ? body.visitor.toLowerCase() : null;
  if (!visitor) return NextResponse.json({ error: "Bad request." }, { status: 400 });

  const name = cleanName(body.name);
  if (!name) {
    return NextResponse.json({ error: "Pick another name: 2 to 12 letters or numbers, and keep it clean." }, { status: 422 });
  }

  const message = cleanMessage(body.message);
  if (message === false) {
    return NextResponse.json({ error: "Change the message: up to 60 characters, no links, and keep it clean." }, { status: 422 });
  }

  // the round has to be one the game could have produced: real dart values,
  // and exactly as many darts as the rules allow (three, plus three more for
  // every set of three worth 100 or more)
  const hits = Array.isArray(body.hits) ? body.hits : null;
  if (!hits || hits.length > MAX_DARTS || !hits.every(isDartValue) || dartsAllowed(hits) !== hits.length) {
    return NextResponse.json({ error: "That round does not add up." }, { status: 422 });
  }
  const score = hits.reduce((sum, p) => sum + p, 0);

  try {
    // the database checks the round again, limits how often a browser can post, and keeps its best
    const { data: best, error } = await client.rpc("darts_submit", { p_visitor: visitor, p_name: name, p_message: message, p_hits: hits });
    if (error) {
      if (/slow down/.test(error.message)) return NextResponse.json({ error: "Slow down a little." }, { status: 429 });
      if (/bad (round|name|message)/.test(error.message)) return NextResponse.json({ error: "That round does not add up." }, { status: 422 });
      throw error;
    }
    return NextResponse.json({ enabled: true, scores: await top(client), best: Math.max(score, Number(best) || 0) });
  } catch {
    return NextResponse.json({ error: "Could not save that. Try again." }, { status: 500 });
  }
}
