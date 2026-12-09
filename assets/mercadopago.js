// Integração Mercado Pago — painel em "Permissões" (status + conectar).
(function(){
 'use strict';
 var URL='https://dhpsvwkytcqasmtaeayv.supabase.co';
 var KEY='sb_publishable_4E1ODSLKb3wkFXBLeMKJCw_5nGlycsz';
 var sb=null;
 function client(){if(!sb&&window.supabase)sb=window.supabase.createClient(URL,KEY);return sb;}
 function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
 function dt(v){if(!v)return '—';try{return new Date(v).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});}catch(_){return '—';}}

 function panel(){
  var host=document.getElementById('permissoes');if(!host)return null;
  var p=document.getElementById('mpPanel');
  if(!p){p=document.createElement('div');p.id='mpPanel';p.className='panel';host.appendChild(p);}
  return p;
 }

 function msg(t){var p=document.getElementById('mpPanel');if(!p)return;var n=document.createElement('div');n.className='note';n.id='mpMsg';n.textContent=t;p.appendChild(n);}

 async function render(){
  var p=panel(),c=client();if(!p||!c)return;
  var s=await c.rpc('mercadopago_status');
  if(s.error){p.classList.add('hidden');return;}
  p.classList.remove('hidden');
  var d=s.data||{},on=d.status==='CONNECTED';
  p.innerHTML='<p class="sectionTitle">INTEGRAÇÃO MERCADO PAGO</p>'+
   (on?'<p><strong>Conectado</strong> · '+esc(d.nickname||'')+'</p><p class="hint">Última leitura: '+dt(d.lastSyncAt)+' · Pendentes de registrar: '+(d.pending||0)+' · Recebidos (30 dias): '+(d.received30d||0)+'</p>'
       :'<p class="hint">Os pagamentos recebidos no Mercado Pago entram na mesma fila de pagamentos do Asaas, para associar à pessoa e ao serviço.</p>')+
   (d.lastError?'<div class="note">Último erro: '+esc(d.lastError)+'</div>':'')+
   '<form id="mpForm" class="filters" autocomplete="off"><div class="field full"><label>Access Token de produção (APP_USR-…)</label><input id="mpToken" type="password" autocomplete="off" placeholder="Cole aqui o Access Token"></div>'+
   '<button class="primary" type="submit">'+(on?'Reconectar':'Conectar Mercado Pago')+'</button></form>'+
   '<p class="hint">O token vai direto para o cofre criptografado do Supabase. Não fica no navegador nem no GitHub. Somente a administradora consegue conectar.</p>';
  document.getElementById('mpForm').addEventListener('submit',async function(e){
   e.preventDefault();var input=document.getElementById('mpToken'),btn=e.target.querySelector('button');
   var token=input.value.trim();input.value='';if(!token)return;
   btn.disabled=true;btn.textContent='Conectando…';
   var r=await c.functions.invoke('mercadopago-connect',{body:{accessToken:token}});
   btn.disabled=false;
   var err=r.error?(r.data&&(r.data.detail||r.data.error))||r.error.message:(r.data&&r.data.error?(r.data.detail||r.data.error):null);
   if(err&&r.error&&r.error.context&&r.error.context.json){try{var j=await r.error.context.json();err=j.detail||j.error||err;}catch(_){}}
   if(err){await render();msg('Não conectou: '+err);return;}
   var fs=(r.data&&r.data.firstSync&&r.data.firstSync.counts)||{};
   await render();msg('Mercado Pago conectado ('+(r.data.account||'')+'). Novas entradas: '+(fs.created||0)+'.');
  });
 }

 function watch(){
  var host=document.getElementById('permissoes');if(!host)return;
  var done=false;
  new MutationObserver(function(){
   if(host.classList.contains('active')&&!done){done=true;render().catch(function(){});}
   if(!host.classList.contains('active'))done=false;
  }).observe(host,{attributes:true,attributeFilter:['class']});
 }
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch);else watch();
})();
