-- Mercado Pago entra na MESMA fila de recebimentos do Asaas.
-- Cada pagamento aprovado vira uma linha em public.asaas_incoming_payments com
-- asaas_payment_id = 'MP-<id>' e provider = 'MERCADO_PAGO'. Assim toda a
-- classificação (associar pessoa, serviço, comissão, caixa) e o Robovaldo
-- continuam funcionando sem mudança. Em sunshine_v4.payments o registro fica com
-- source='ASAAS' (significa "veio da fila automática") e external_ref 'MP-<id>'.

create extension if not exists pg_net;

alter table public.asaas_incoming_payments
  add column if not exists provider text not null default 'ASAAS';
create index if not exists asaas_incoming_payments_provider_idx
  on public.asaas_incoming_payments(provider, received_at desc);

create table if not exists public.mercadopago_integration_settings(
  id uuid primary key default gen_random_uuid(),
  status text not null default 'NOT_CONFIGURED',
  mp_user_id text,
  mp_nickname text,
  last_sync_at timestamptz,
  last_event_at timestamptz,
  last_error text,
  connected_at timestamptz,
  connected_by uuid references public.team_members(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.mercadopago_integration_settings enable row level security;
revoke all on table public.mercadopago_integration_settings from anon, authenticated;

-- Segredos no Vault (mesmo padrão do Asaas).
create or replace function public.mercadopago_store_token(p_token text)
returns void language plpgsql security definer set search_path to 'public','vault' as $$
declare v_existing uuid;
begin
  select id into v_existing from vault.secrets where name='sunshine_mercadopago_access_token' limit 1;
  if v_existing is null then
    perform vault.create_secret(p_token,'sunshine_mercadopago_access_token','Mercado Pago access token - Ecossistema Sunshine',null);
  else
    perform vault.update_secret(v_existing,p_token,'sunshine_mercadopago_access_token','Mercado Pago access token - Ecossistema Sunshine',null);
  end if;
end;$$;

create or replace function public.mercadopago_get_token()
returns text language plpgsql security definer set search_path to 'public','vault' as $$
declare v text;
begin
  select decrypted_secret into v from vault.decrypted_secrets where name='sunshine_mercadopago_access_token' order by created_at desc limit 1;
  return v;
end;$$;

-- Chave interna usada só pelo agendamento (pg_cron -> edge function).
create or replace function public.mercadopago_sync_key()
returns text language plpgsql security definer set search_path to 'public','vault','extensions' as $$
declare v text;
begin
  select decrypted_secret into v from vault.decrypted_secrets where name='sunshine_mercadopago_sync_key' limit 1;
  if v is null then
    v:=encode(extensions.gen_random_bytes(32),'hex');
    perform vault.create_secret(v,'sunshine_mercadopago_sync_key','Chave interna do sync Mercado Pago',null);
  end if;
  return v;
end;$$;

revoke all on function public.mercadopago_store_token(text) from public, anon, authenticated;
revoke all on function public.mercadopago_get_token() from public, anon, authenticated;
revoke all on function public.mercadopago_sync_key() from public, anon, authenticated;
grant execute on function public.mercadopago_store_token(text) to service_role;
grant execute on function public.mercadopago_get_token() to service_role;
grant execute on function public.mercadopago_sync_key() to service_role;

-- Status para a tela (somente equipe interna).
create or replace function public.mercadopago_status()
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare s public.mercadopago_integration_settings%rowtype; v jsonb;
begin
  if not private.is_internal_member() then raise exception 'Usuário não autorizado.'; end if;
  select * into s from public.mercadopago_integration_settings order by created_at limit 1;
  select jsonb_build_object(
    'status',coalesce(s.status,'NOT_CONFIGURED'),'nickname',s.mp_nickname,
    'lastSyncAt',s.last_sync_at,'lastEventAt',s.last_event_at,'lastError',s.last_error,'connectedAt',s.connected_at,
    'pending',(select count(*) from public.asaas_incoming_payments where provider='MERCADO_PAGO' and classification_status='PENDING'),
    'received30d',(select count(*) from public.asaas_incoming_payments where provider='MERCADO_PAGO' and received_at>now()-interval '30 days'))
  into v;
  return v;
end;$$;
revoke all on function public.mercadopago_status() from public, anon;
grant execute on function public.mercadopago_status() to authenticated;

-- Pagamento criado a partir de uma entrada do Mercado Pago: rótulo correto.
create or replace function private.mercadopago_payment_label()
returns trigger language plpgsql as $$
begin
  if new.source='ASAAS' and coalesce(new.external_ref,'') like 'MP-%' then
    new.notes:=replace(coalesce(new.notes,''),'webhook do Asaas','Mercado Pago');
    new.payer_snapshot:=coalesce(new.payer_snapshot,'{}'::jsonb)||jsonb_build_object('provider','MERCADO_PAGO');
  end if;
  return new;
end;$$;
drop trigger if exists mercadopago_payment_label on sunshine_v4.payments;
create trigger mercadopago_payment_label before insert on sunshine_v4.payments
  for each row execute function private.mercadopago_payment_label();

-- Busca automática a cada 5 minutos (só roda depois de conectado).
select cron.unschedule(jobid) from cron.job where jobname='sunshine-mercadopago-sync';
select cron.schedule('sunshine-mercadopago-sync','*/5 * * * *',$cron$
  select net.http_post(
    url:='https://dhpsvwkytcqasmtaeayv.supabase.co/functions/v1/mercadopago-sync',
    headers:=jsonb_build_object('content-type','application/json','x-sync-key',public.mercadopago_sync_key()),
    body:='{"mode":"poll"}'::jsonb,
    timeout_milliseconds:=55000)
  where exists(select 1 from public.mercadopago_integration_settings where status='CONNECTED');
$cron$);
