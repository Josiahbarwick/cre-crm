// Supabase Edge Function: "todo-widget"
// Lets a person's own Claude (and so their phone widget) see and tick off their own CRM to-dos.
// It speaks MCP, the protocol Claude's connectors use.
//
// The address ends in the person's private code (CRM > Settings > Phone widget). The database checks the
// code and only ever returns that person's to-dos. See schema_v21.sql. No service key is used here.
//
// Deploy with "Verify JWT" OFF: Claude has no CRM login, the code in the address is the key.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const TOOLS = [
  {
    name: "list_my_todos",
    title: "List my CRM to-dos",
    description: "The owner's open to-dos in the CRM, soonest due first (at most 40). Returns {total, todos: [{id, title, due (YYYY-MM-DD or null), priority}]}.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List my CRM to-dos", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "complete_todo",
    title: "Mark a CRM to-do done",
    description: "Marks one of the owner's to-dos as done in the CRM. Send done: false to open it again.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The to-do's id" }, done: { type: "boolean", description: "true by default" } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { title: "Mark a CRM to-do done", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

async function rpc(name: string, args: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`Database answered ${r.status}`);
  return await r.json();
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const result = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const failed = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const OFF = "This to-do link is turned off. Make a new one in the CRM under Settings > Phone widget.";

async function callTool(code: string, name: string, args: any) {
  if (name === "list_my_todos") {
    const data = await rpc("widget_todos", { p_code: code });
    return data === null ? failed(OFF) : result(data);
  }
  if (name === "complete_todo") {
    const id = String(args?.id ?? "");
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return failed("That isn't a to-do id.");
    const done = args?.done !== false;
    const ok = await rpc("widget_todo_done", { p_code: code, p_id: id, p_done: done });
    return ok === null ? failed(OFF) : ok ? result({ id, done }) : failed("No such to-do on your list.");
  }
  return null;
}

async function answer(code: string, m: any) {
  const isRequest = m && typeof m === "object" && m.id !== undefined && m.id !== null && typeof m.method === "string";
  if (!isRequest) return null; // notifications need no answer
  const ok = (r: unknown) => ({ jsonrpc: "2.0", id: m.id, result: r });
  const err = (c: number, message: string) => ({ jsonrpc: "2.0", id: m.id, error: { code: c, message } });
  try {
    if (m.method === "initialize") {
      const asked = m.params?.protocolVersion;
      return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1], capabilities: { tools: {} }, serverInfo: { name: "CRM To-dos", version: "1.0.0" } });
    }
    if (m.method === "ping") return ok({});
    if (m.method === "tools/list") return ok({ tools: TOOLS });
    if (m.method === "tools/call") {
      const r = await callTool(code, m.params?.name, m.params?.arguments);
      return r ? ok(r) : err(-32602, "Unknown tool");
    }
    return err(-32601, "Method not found");
  } catch (e) {
    console.error("todo-widget:", (e as Error).message);
    return m.method === "tools/call" ? ok(failed("The CRM didn't answer. Try again in a minute.")) : err(-32603, "Internal error");
  }
}

Deno.serve(async (req: Request) => {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  const code = parts[parts.length - 1] ?? "";
  if (!/^[0-9a-f]{64}$/.test(code)) return reply({ error: "Not found" }, 404);
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const text = await req.text();
  if (text.length > 20_000) return reply({ error: "Too large" }, 413);
  let body: any;
  try { body = JSON.parse(text); } catch { return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.slice(0, 10).map((m) => answer(code, m)))).filter(Boolean);
    return out.length ? reply(out) : new Response(null, { status: 202 });
  }
  const out = await answer(code, body);
  return out ? reply(out) : new Response(null, { status: 202 });
});
