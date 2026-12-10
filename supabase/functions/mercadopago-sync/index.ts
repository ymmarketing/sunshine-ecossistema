import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Mercado Pago -> fila "Entradas a registrar" (mesma do Asaas).
// Duas entradas:
//  1) agendamento (pg_cron, header x-sync-key): busca os pagamentos dos últimos dias;
//  2) notificação do Mercado Pago (webhook "Pagamentos"): busca só o pagamento avisado.
// Nada que chega na requisição é gravado direto: o pagamento é sempre relido na API
// do Mercado Pago com o token da Sunshine, então uma notificação falsa não cria entrada.

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
const API = "https://api.mercadopago.com";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const norm = (v: unknown) => String(v ?? "").replace(/\D/g, "");

function billingType(p: any): string {
  const m = String(p?.payment_method_id || "").toLowerCase();
  const t = String(p?.payment_type_id || "").toLowerCase();
  if (m === "pix" || t === "bank_transfer") return "PIX";
  if (t === "credit_card") return "CREDIT_CARD";
  if (t === "debit_card" || t === "prepaid_card") return "DEBIT_CARD";
  if (t === "ticket") return "BOLETO";
  if (t === "account_money") return "PIX";
  return "UNDEFINED";
}

function statusOf(p: any): string | null {
  const s = String(p?.status || "");
  if (s === "approved") return p?.money_release_status === "released" || billingType(p) === "PIX" ? "RECEIVED" : "CONFIRMED";
  if (s === "refunded") return "REFUNDED";
  if (s === "charged_back") return "CHARGEBACK_REQUESTED";
  if (s === "cancelled" || s === "rejected") return null;
  return null; // pending / in_process: espera aprovar
}

function payerInfo(p: any) {
  const bank = p?.point_of_interaction?.transaction_data?.bank_info?.payer || {};
  const payer = p?.payer || {};
  const fromPayer = [payer.first_name, payer.last_name].filter(Boolean).join(" ").trim();
  // No Pix recebido na chave o Mercado Pago NÃO informa o nome da pessoa:
  // bank_info.payer.long_name é o banco de origem e payer.identification é o CNPJ do banco.
  const bankName = String(bank.long_name || "").trim();
  const holder = String(bank.account_holder_name || fromPayer || "").trim();
  const shortBank = bankName.replace(/\s*-\s*INSTITUI[ÇC][ÃA]O DE PAGAMENTO/i, "").slice(0, 70).trim();
  const name = holder || (shortBank ? `Nome não informado · Pix via ${shortBank}` : null);
  const idType = String(payer?.identification?.type || "").toUpperCase();
  const doc = idType === "CPF" ? payer.identification.number : (holder ? payer?.identification?.number || null : null);
  const email = String(payer?.email || "").includes("@") && !String(payer.email).endsWith("@testuser.com") ? String(payer.email) : null;
  const phone = payer?.phone?.number ? `${payer.phone.area_code || ""}${payer.phone.number}` : null;
  return { name, doc, email, phone };
}

async function mp(path: string, token: string) {
  const r = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
  if (!r.ok) throw new Error(`Mercado Pago ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return await r.json();
}

async function upsertPayment(p: any, me: string) {
  const collector = String(p?.collector_id ?? p?.collector?.id ?? "");
  if (collector && collector !== me) return "skip_not_collector";
  if (String(p?.payer?.id ?? "") === me) return "skip_self";
  const st = statusOf(p);
  const externalId = `MP-${p.id}`;
  const { data: existing } = await supabase.from("asaas_incoming_payments")
    .select("id,classification_status,matched_client_id").eq("asaas_payment_id", externalId).maybeSingle();
  if (!st) return "skip_status";
  if (!existing && (st === "REFUNDED" || st === "CHARGEBACK_REQUESTED")) return "skip_refund_unknown";

  const who = payerInfo(p);
  let matched: string | null = existing?.matched_client_id || null;
  if (!matched && who.doc) {
    const { data } = await supabase.from("clients").select("id,document_number").not("document_number", "is", null);
    matched = (data || []).find((c: any) => norm(c.document_number) === norm(who.doc))?.id || null;
  }
  if (!matched && who.email) {
    const { data } = await supabase.from("clients").select("id").ilike("email", who.email).limit(1).maybeSingle();
    matched = data?.id || null;
  }

  const gross = Number(p?.transaction_amount || 0);
  const net = p?.transaction_details?.net_received_amount;
  const row: any = {
    provider: "MERCADO_PAGO",
    asaas_payment_id: externalId,
    asaas_customer_id: p?.payer?.id ? `MP-${p.payer.id}` : null,
    latest_event_id: `MP-${p.id}-${p.date_last_updated || ""}`,
    latest_event_type: st === "REFUNDED" ? "PAYMENT_REFUNDED" : "PAYMENT_RECEIVED",
    asaas_status: st,
    gross_amount: gross,
    net_amount: net == null ? null : Number(net),
    billing_type: billingType(p),
    due_date: null,
    payment_date: p?.date_approved || p?.date_created || null,
    description: p?.description || null,
    external_reference: p?.external_reference || null,
    customer_name: who.name,
    customer_email: who.email,
    customer_phone: who.phone,
    customer_document: who.doc,
    customer_snapshot: { payer: p?.payer || {}, bank_payer: p?.point_of_interaction?.transaction_data?.bank_info?.payer || {} },
    payment_snapshot: {
      id: p.id, status: p.status, status_detail: p.status_detail, operation_type: p.operation_type,
      payment_method_id: p.payment_method_id, payment_type_id: p.payment_type_id,
      money_release_status: p.money_release_status, date_created: p.date_created, date_approved: p.date_approved,
      fee_details: p.fee_details || [], installments: p.installments,
    },
    matched_client_id: matched,
    received_at: existing ? undefined : new Date().toISOString(),
  };
  if (row.received_at === undefined) delete row.received_at;

  if (!existing) {
    row.classification_status = "PENDING";
    const { error } = await supabase.from("asaas_incoming_payments").insert(row);
    if (error && error.code !== "23505") throw new Error(error.message);
    return "created";
  }
  await supabase.from("asaas_incoming_payments").update(row).eq("id", existing.id);
  if (st === "REFUNDED") {
    await supabase.from("payments").update({ status: "REFUNDED", updated_at: new Date().toISOString() })
      .eq("source", "ASAAS").eq("external_ref", externalId);
  }
  return "updated";
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = new URL(req.url);
  let body: any = {};
  try { body = await req.json(); } catch { /* notificação pode vir sem corpo */ }

  const { data: settings } = await supabase.from("mercadopago_integration_settings").select("*")
    .order("created_at", { ascending: true }).limit(1).maybeSingle();
  if (!settings?.mp_user_id || settings.status !== "CONNECTED") return json({ error: "integration_not_configured" }, 503);
  const { data: token } = await supabase.rpc("mercadopago_get_token");
  if (!token) return json({ error: "token_missing" }, 503);
  const me = String(settings.mp_user_id);

  const syncKey = req.headers.get("x-sync-key") || "";
  const notifiedId = body?.data?.id || url.searchParams.get("data.id") ||
    (url.searchParams.get("topic") === "payment" ? url.searchParams.get("id") : null);
  const type = String(body?.type || body?.topic || url.searchParams.get("type") || url.searchParams.get("topic") || "");

  try {
    // 2) notificação do Mercado Pago
    if (!syncKey) {
      if (!notifiedId || !type.includes("payment")) return json({ ok: true, ignored: true });
      const p = await mp(`/v1/payments/${encodeURIComponent(String(notifiedId))}`, token);
      const result = await upsertPayment(p, me);
      await supabase.from("mercadopago_integration_settings")
        .update({ last_event_at: new Date().toISOString(), last_error: null, updated_at: new Date().toISOString() }).eq("id", settings.id);
      return json({ ok: true, result });
    }

    // 1) agendamento
    const { data: expected } = await supabase.rpc("mercadopago_sync_key");
    if (!expected || syncKey !== expected) return json({ error: "unauthorized" }, 401);
    const days = Math.min(Math.max(Number(body?.days || 3), 1), 30);
    const begin = new Date(Date.now() - days * 86400000).toISOString();
    const end = new Date().toISOString();
    const counts: Record<string, number> = {};
    for (let offset = 0; offset < 1000; offset += 100) {
      const q = `/v1/payments/search?sort=date_created&criteria=desc&range=date_created&begin_date=${encodeURIComponent(begin)}&end_date=${encodeURIComponent(end)}&limit=100&offset=${offset}`;
      const page = await mp(q, token);
      for (const p of page?.results || []) {
        const r = await upsertPayment(p, me);
        counts[r] = (counts[r] || 0) + 1;
      }
      if ((page?.results || []).length < 100) break;
    }
    // Cartão aprovado ainda não liberado: confere de novo até liberar.
    const { data: waiting } = await supabase.from("asaas_incoming_payments").select("asaas_payment_id")
      .eq("provider", "MERCADO_PAGO").eq("asaas_status", "CONFIRMED").limit(50);
    for (const w of waiting || []) {
      const p = await mp(`/v1/payments/${encodeURIComponent(String(w.asaas_payment_id).slice(3))}`, token);
      await upsertPayment(p, me);
    }
    await supabase.from("mercadopago_integration_settings")
      .update({ last_sync_at: new Date().toISOString(), last_error: null, updated_at: new Date().toISOString() }).eq("id", settings.id);
    return json({ ok: true, days, counts });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await supabase.from("mercadopago_integration_settings")
      .update({ last_error: message, updated_at: new Date().toISOString() }).eq("id", settings.id);
    return json({ error: "sync_failed", detail: message }, 500);
  }
});
