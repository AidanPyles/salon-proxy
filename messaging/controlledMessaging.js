// No dotenv, provider construction, listener or background worker in this module.
const express = require('express');
const twilio = require('twilio');
const { randomUUID } = require('node:crypto');
const { resumeAvailability } = require('./resumeAvailability');

function failure(code, status = 409) { return Object.assign(new Error(code), { code, status }); }
function createRepository(client) {
  return {
    async provider(salon,conversation,action,payload){
      const {data,error}=await client.rpc('inbox_provider',{p_salon:salon,p_conversation:conversation,p_action:action,p_payload:payload});
      if(error)throw failure(/INBOX_[A-Z_]+/.exec(error.message||'')?.[0]||'INBOX_STORAGE_UNAVAILABLE');return data;
    },
    async reconcile(salon,conversation,action,payload){
      const {data,error}=await client.rpc('inbox_reconcile',{p_salon:salon,p_conversation:conversation,p_action:action,p_payload:payload});
      if(error)throw failure(/INBOX_[A-Z_]+/.exec(error.message||'')?.[0]||'INBOX_STORAGE_UNAVAILABLE');
      return data;
    },
    async action(salonId, conversationId, action, payload = {}) {
      const { data, error } = await client.rpc('inbox_control_action', {
        p_salon: salonId, p_conversation: conversationId || null, p_action: action, p_payload: payload,
      });
      if (error) {
        const code = /INBOX_[A-Z_]+/.exec(error.message || '')?.[0] || 'INBOX_STORAGE_UNAVAILABLE';
        throw failure(code, code === 'INBOX_NOT_FOUND' ? 404 : 409);
      }
      return data;
    },
  };
}

function createSecurity({ supabase, authToken, publicBaseUrl, accountSid }) {
  // Never reconstruct public origin from untrusted Host/X-Forwarded-* headers.
  function signature(req, res, next) {
    try {
      const origin = new URL(publicBaseUrl);
      if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw Error();
      const signature = req.get('X-Twilio-Signature');
      if (!authToken || !accountSid || !signature || req.body.AccountSid !== accountSid ||
          !twilio.validateRequest(authToken, signature, `${origin.origin}${req.originalUrl}`, req.body)) {
        return res.status(403).json({ error: 'INBOX_INVALID_SIGNATURE' });
      }
      next();
    } catch { res.status(503).json({ error: 'INBOX_WEBHOOK_CONFIGURATION_REQUIRED' }); }
  }
  async function authorize(req, res, next) {
    try {
      const match = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
      if (!match) return res.status(401).json({ error: 'INBOX_AUTH_REQUIRED' });
      const { data, error } = await supabase.auth.getUser(match[1]);
      if (error || !data?.user) return res.status(401).json({ error: 'INBOX_AUTH_REQUIRED' });
      const salonId = req.body.salon_id;
      if (typeof salonId !== 'string' || !/^[0-9a-f-]{36}$/i.test(salonId)) return res.status(400).json({ error: 'INBOX_INVALID_SCOPE' });
      const [membership, admin] = await Promise.all([
        supabase.from('salon_users').select('salon_id').eq('user_id', data.user.id).eq('salon_id', salonId).maybeSingle(),
        supabase.from('admin_users').select('id').eq('user_id', data.user.id).maybeSingle(),
      ]);
      if (membership.error || admin.error) return res.status(503).json({ error: 'INBOX_AUTH_UNAVAILABLE' });
      if (!membership.data && !admin.data) return res.status(403).json({ error: 'INBOX_FORBIDDEN' });
      req.inboxUser = data.user.id;
      next();
    } catch { res.status(503).json({ error: 'INBOX_AUTH_UNAVAILABLE' }); }
  }
  return { signature, authorize };
}

function createControlledRouter({ repository, supabase, enabledSalonIds = [], security, chatAdapter, reconciler, testRunId = null }) {
  const router = express.Router();
  const enabled = new Set(enabledSalonIds);
  const wrap = fn => async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (error) { res.status(error.status || 503).json({ success: false, error: error.code || 'INBOX_UNAVAILABLE' }); }
  };
  const reconciliation = reconciler || require('./operatorReconciliation').createReconciler({repository});
  router.post('/inbox-reconciliation',security.authorize,wrap(async(req,res)=>{
    const b=req.body;
    if(!enabled.has(b.salon_id))return res.json({enabled:false});
    if(typeof b.conversation_id!=='string'||! /^[0-9a-f-]{36}$/i.test(b.conversation_id))throw failure('INBOX_INVALID_SCOPE',400);
    let result;
    if(b.action==='list')result=await reconciliation.list(b.salon_id,b.conversation_id,req.inboxUser);
    else if(b.action==='resolve'){
      if(![b.operation,b.request_id].every(x=>typeof x==='string'&&/^[0-9a-f-]{36}$/i.test(x)))throw failure('INBOX_OPERATION_REQUIRED',400);
      result=await reconciliation.resolve({salon:b.salon_id,conversation:b.conversation_id,user:req.inboxUser,operation:b.operation,requestId:b.request_id,reference:b.reference||''});
    }else throw failure('INBOX_INVALID_ACTION',400);
    res.json({success:true,enabled:true,...result});
  }));
  const dashboard = ['/dashboard-send-message', '/dashboard-start-conversation', '/inbox-control'];
  router.post(dashboard, security.authorize, wrap(async (req, res, next) => {
    const b = req.body;
    if (!enabled.has(b.salon_id)) {
      if (req.path === '/inbox-control') return res.json({ enabled: false });
      return next(); // Existing authenticated legacy behavior, no new schema needed.
    }
    const action = req.path === '/inbox-control' ? b.action : 'manual';
    const requestScope={tenant:b.salon_id,conversation:b.conversation_id,run:testRunId||'persistent'};
    // Isolated runs reuse synthetic IDs. An old browser must not submit into a new DB.
    if(action==='manual'&&(testRunId||b.request_scope)&&(!b.request_scope||
      ['tenant','conversation','run'].some(k=>b.request_scope[k]!==requestScope[k])))
      throw failure('INBOX_REQUEST_SCOPE_MISMATCH',409);
    if (!['get', 'takeover', 'resume', 'manual'].includes(action)) throw failure('INBOX_INVALID_ACTION', 400);
    if (!['get'].includes(action) && (typeof b.operation_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(b.operation_id))) throw failure('INBOX_OPERATION_REQUIRED', 400);
    const eligibility = current => chatAdapter?.getResumeAvailability
      ? chatAdapter.getResumeAvailability(current)
      : resumeAvailability(current,{configured:!!chatAdapter});
    if(action==='resume'){
      const current=await repository.action(b.salon_id,b.conversation_id,'get');
      const available=await eligibility(current);
      if(!available.allowed)return res.status(409).json({success:false,error:'INBOX_RESUME_UNAVAILABLE',enabled:true,...current,resume_ai:available});
    }
    if (action === 'resume' && chatAdapter) {
      const session = await chatAdapter.resume({ salonId: b.salon_id, conversationId: b.conversation_id,
        userId: req.inboxUser, operationId: b.operation_id, expectedGeneration: b.expected_generation });
      const current = await repository.action(b.salon_id, b.conversation_id, 'get');
      return res.json({ success: true, enabled: true, ...current, request_scope:requestScope, chat_session: session, resume_ai:await eligibility(current) });
    }
    const data = await repository.action(b.salon_id, b.conversation_id, action, {
      customer: b.customer_number, body: b.message, operation: b.operation_id, user: req.inboxUser,
      expected_generation: b.expected_generation,
    });
    res.json({ success: true, enabled: true, ...data, request_scope:requestScope, resume_ai:await eligibility(data) });
  }));
  router.post(['/sms-webhook', '/message-status-webhook', '/voice-webhook', '/call-status'], security.signature,
    wrap(async (req, res, next) => {
      // Flag completely absent: existing signed legacy flow, no new DB dependency.
      if (!enabled.size) return next();
      if (req.path === '/message-status-webhook') {
        if(req.query.inbox_operation){
          const q=req.query;
          if(!enabled.has(q.inbox_salon))throw failure('INBOX_FEATURE_DISABLED');
          await repository.provider(q.inbox_salon,q.inbox_conversation,'link_callback',{operation:q.inbox_operation,account:req.body.AccountSid,sid:req.body.MessageSid});
        }
        // RPC first resolves SID to a known controlled outbox. Unknown legacy SID falls through.
        const data = await repository.action(null, null, 'callback', {
          account: req.body.AccountSid, sid: req.body.MessageSid,
          status: req.body.MessageStatus || req.body.SmsStatus, code: req.body.ErrorCode || null,
          enabled_salons: [...enabled],
        });
        if (!data.handled) return next();
        return res.type('text/xml').send('<Response/>');
      }
      const to = req.body.To || req.query.to;
      const { data: salon, error } = await supabase.from('salons').select('id,owner_phone').eq('twilio_number', to).maybeSingle();
      if (error) throw failure('INBOX_ROUTING_UNAVAILABLE', 503);
      if (!salon || !enabled.has(salon.id)) return next();
      // Suppress legacy missed-call and owner-alert send bypasses for controlled tenants.
      if (req.path !== '/sms-webhook') return res.type('text/xml').send('<Response/>');
      // All SMS senders, including the owner's test phone, are customer inputs.
      // No @code command may bypass authenticated dashboard human handling.
      const count = Number(req.body.NumMedia || 0);
      if (!Number.isInteger(count) || count < 0 || count > 10) throw failure('INBOX_INVALID_MEDIA', 400);
      const media = Array.from({ length: count }, (_, i) => ({ url: req.body[`MediaUrl${i}`], contentType: req.body[`MediaContentType${i}`] }));
      if (media.some(item => typeof item.url !== 'string' || item.url.length > 2048 || !/^https:\/\//.test(item.url) || typeof item.contentType !== 'string' || item.contentType.length > 100)) throw failure('INBOX_INVALID_MEDIA', 400);
      await repository.action(salon.id, null, 'inbound', {
        account: req.body.AccountSid, sid: req.body.MessageSid, customer: req.body.From,
        body: req.body.Body || (media.length ? '[Media received]' : ''), optout: req.body.OptOutType || null, media,
      });
      res.type('text/xml').send('<Response/>');
    }));
  return router;
}

// Only explicitly injected providers can execute; not mounted as a live worker.
// One DB lease serializes sends/mutations with effective takeover across processes.
function createExecutor(repository, provider) {
  async function execute(salon, conversation, action, generation, operation, body) {
    const claim = await repository.action(salon, conversation, 'claim', { kind: action, generation, operation });
    if (!claim.claimed) return claim;
    try {
      const result = await body(claim);
      // A DB write failure after external acceptance is also uncertain; never retry provider.
      return await repository.action(salon, conversation, 'finish', {
        lease: claim.lease, status: 'accepted', sid: result?.sid || null,
      });
    } catch {
      await repository.action(salon, conversation, 'finish', { lease: claim.lease, status: 'uncertain' });
      return { status: 'uncertain' };
    }
  }
  return {
    send: (salon, conversation, operation) => execute(salon, conversation, 'send', null, operation,
      claim => provider.send({ salon, conversation, from: claim.from, to: claim.to, body: claim.body, operation })),
    // Future booking adapter MUST use this lease. No existing booking route is granted access.
    mutate: (salon, conversation, generation, operation, mutation) => execute(salon, conversation, 'mutation', generation, operation, mutation),
    async generate(salon, conversation, generation, operation, prompt) {
      const check = await repository.action(salon, conversation, 'check_ai', { generation });
      if (!check.allowed) return { discarded: true };
      const body = await provider.generate(prompt);
      return repository.action(salon, conversation, 'queue_ai', { generation, operation, body });
    },
  };
}
module.exports = { createRepository, createSecurity, createControlledRouter, createExecutor, newOperationId: randomUUID };
