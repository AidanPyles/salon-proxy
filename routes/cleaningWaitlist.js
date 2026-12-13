const express=require('express');
const {fail}=require('../services/cleaningPricing');
function createWaitlistRouter({supabase,repository,enabledSalonIds=[]}){
 const r=express.Router(),enabled=new Set(enabledSalonIds);
 r.post('/cleaning-waitlist',async(req,res)=>{res.set('Cache-Control','no-store');try{
  const token=/^Bearer (\S+)$/.exec(req.get('authorization')||'');if(!token)throw fail('CLEANING_AUTH_REQUIRED',401);
  const {data,error}=await supabase.auth.getUser(token[1]);if(error||!data?.user)throw fail('CLEANING_AUTH_REQUIRED',401);
  const b=req.body||{},salon=b.salon_id;if(!/^[a-f0-9-]{36}$/i.test(salon||''))throw fail('CLEANING_INVALID_SCOPE',400);
  const [a,m]=await Promise.all([supabase.from('admin_users').select('id').eq('user_id',data.user.id).maybeSingle(),supabase.from('salon_users').select('salon_id').eq('salon_id',salon).eq('user_id',data.user.id).maybeSingle()]);
  if(a.error||m.error)throw fail('CLEANING_AUTH_UNAVAILABLE',503);if(!a.data||!m.data)throw fail('CLEANING_ADMIN_REQUIRED',403);
  if(!enabled.has(salon))return res.json({enabled:false});
  if(!['list','configure'].includes(b.action))throw fail('CLEANING_INVALID_ACTION',400);
  res.json({enabled:true,...await repository.action(salon,b.action,{mode:b.mode,expected_revision:b.expected_revision,...(Object.hasOwn(b,'pricing_version')?{pricing_version:b.pricing_version}:{})},data.user.id)});
 }catch(e){res.status(e.status||409).json({error:e.code||'CLEANING_WAITLIST_UNAVAILABLE'});}});return r;
}
module.exports={createWaitlistRouter};
