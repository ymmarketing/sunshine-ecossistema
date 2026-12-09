import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Conecta a conta Mercado Pago da Sunshine: valida o Access Token, guarda no Vault,
// grava a conta conectada e já traz os pagamentos dos últimos 30 dias.

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const service = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

const allowedOrigins = new Set([
  "https://sunshine.ymnegocios.com.br",
  "https://sunshine-ecossistema.vercel.app",
  "https://sunshine-ecossistema-ym-marketing-negocios.vercel.app",
]);
const cors = (req: Request) => {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": allowedOrigins.has(origin) ? origin : "https://sunshine.ymnegocios.com.br",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
};
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(req) } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "method_not_allowed" }, 405);

  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return json(req, { error: "unauthorized" }, 401);
  const { data: userData, error: userError } = await service.auth.getUser(jwt);
  if (userError || !userData?.user) return json(req, { error: "unauthorized" }, 401);
  const { data: member } = await service.from("team_members").select("id,role,active")
    .eq("auth_user_id", userData.user.id).eq("active", true).maybeSingle();
  if (!member || member.role !== "ADMIN") return json(req, { error: "admin_required", detail: "Somente a administradora pode conectar o Mercado Pago." }, 403);

  let body: any;
  try { body = await req.json(); } catch { return json(req, { error: "invalid_json" }, 400); }
  const token = String(body?.accessToken || "").trim();
  if (!/^APP_USR-/.test(token)) {
    return json(req, { error: "invalid_token", detail: "Use o Access Token de PRODUÇÃO (começa com APP_USR-)." }, 400);
  }

  try {
    const r = await fetch("https://api.mercadopago.com/users/me", { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) return json(req, { error: "mp_auth_failed", detail: `Mercado Pago recusou o token (${r.status}).` }, 400);
    const me: any = await r.json();

    const { error: vaultError } = await service.rpc("mercadopago_store_token", { p_token: token });
    if (vaultError) return json(req, { error: "vault_store_failed", detail: vaultError.message }, 500);

    const patch = {
      status: "CONNECTED", mp_user_id: String(me.id), mp_nickname: me.nickname || me.email || null,
      connected_at: new Date().toISOString(), connected_by: member.id, last_error: null, updated_at: new Date().toISOString(),
    };
    const { data: settings } = await service.from("mercadopago_integration_settings").select("id")
      .order("created_at", { ascending: true }).limit(1).maybeSingle();
    if (settings?.id) await service.from("mercadopago_integration_settings").update(patch).eq("id", settings.id);
    else await service.from("mercadopago_integration_settings").insert(patch);

    // Primeira carga: últimos 30 dias.
    const { data: syncKey } = await service.rpc("mercadopago_sync_key");
    const sync = await fetch(`${supabaseUrl}/functions/v1/mercadopago-sync`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-key": String(syncKey) },
      body: JSON.stringify({ mode: "poll", days: 30 }),
    });
    const syncResult = await sync.json().catch(() => ({}));

    return json(req, {
      ok: true, account: patch.mp_nickname,
      webhookUrl: `${supabaseUrl}/functions/v1/mercadopago-sync`,
      firstSync: syncResult,
    });
  } catch (err) {
    return json(req, { error: "unexpected_error", detail: err instanceof Error ? err.message : String(err) }, 500);
  }
});
