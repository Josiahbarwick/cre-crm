// Supabase Edge Function: "assistant"
// A thin, team-only relay between the CRM and Anthropic's Messages API.
// The Anthropic key lives here as a secret (ANTHROPIC_API_KEY), never in the website.
//
// Deploy: Supabase dashboard > Edge Functions > Deploy a new function > name it "assistant",
// paste this file, then Edge Functions > Secrets: add ANTHROPIC_API_KEY.
// Optional secret ASSISTANT_MODEL overrides the default model.

import { createClient } from "npm:@supabase/supabase-js@2";

const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = Deno.env.get("ASSISTANT_MODEL") ?? "claude-sonnet-5-5";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  // Only signed-in team members (same rule as the CRM's data: schema_v14 is_team()).
  const auth = req.headers.get("Authorization") ?? "";
  const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: userData, error: userErr } = await sb.auth.getUser();
  if (userErr || !userData?.user) return json({ error: "Sign in to the CRM first." }, 401);
  const { data: isTeam, error: teamErr } = await sb.rpc("is_team");
  if (teamErr || isTeam !== true) return json({ error: "The Assistant is for team members only." }, 403);

  if (req.method === "GET") return json({ ok: true, configured: Boolean(ANTHROPIC_KEY), model: MODEL });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  if (!ANTHROPIC_KEY) return json({ error: "The Assistant isn't set up yet: add the ANTHROPIC_API_KEY secret to this function." }, 503);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request body." }, 400); }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return json({ error: "No messages." }, 400);
  if (JSON.stringify(messages).length > 900_000) return json({ error: "This conversation is too long — start a new one." }, 413);

  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: Math.min(Number(body.max_tokens) || 2048, 4096),
      system: typeof body.system === "string" ? body.system.slice(0, 40_000) : undefined,
      tools: Array.isArray(body.tools) ? body.tools.slice(0, 40) : undefined,
      messages,
    }),
  });
  const data = await upstream.json().catch(() => ({ error: { message: "Bad response from Anthropic." } }));
  if (!upstream.ok) return json({ error: data?.error?.message ?? `Anthropic error ${upstream.status}` }, 502);
  return json(data);
});
