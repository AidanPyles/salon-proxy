const express=require('express');
const {fail}=require('../services/cleaningPricing');
function createCleaningOperationsRouter({supabase,operations,enabledSalonIds=[]}){
 const r=express.Router(),enabled=new Set(enabledSalonIds);
 r.post('/cleaning-operations',express.json({limit:'8kb'}),async(req,res)=>{res.set('Cache-Control','no-store');try{
  const token=/^Bearer (\S+)$/.exec(req.get('authorization')||'');if(!token)throw fail('CLEANING_AUTH_REQUIRED',401);
  const {data,error}=await supabase.auth.getUser(token[1]);if(error||!data?.user)throw fail('CLEANING_AUTH_REQUIRED',401);
  const salon=req.body?.salon_id,conversation=req.body?.conversation_id;
  if(typeof salon!=='string'||! /^[0-9a-f-]{36}$/i.test(salon)||conversation!=null&&!/^[0-9a-f-]{36}$/i.test(conversation))throw fail('CLEANING_INVALID_SCOPE',400);
  const [admin,member]=await Promise.all([supabase.from('admin_users').select('id').eq('user_id',data.user.id).maybeSingle(),supabase.from('salon_users').select('salon_id').eq('user_id',data.user.id).eq('salon_id',salon).maybeSingle()]);
  if(admin.error||member.error)throw fail('CLEANING_AUTH_UNAVAILABLE',503);
  if(!member.data||!admin.data)throw fail('CLEANING_ADMIN_REQUIRED',403);
  if(!enabled.has(salon))return res.json({success:true,enabled:false});
  if(!['list','acknowledge','complete_visit','review_job_details','change_context','change_prepare','change_present','change_approve','change_apply','change_reconcile','change_abandon'].includes(req.body.action))throw fail('CLEANING_INVALID_ACTION',400);
  const payload=req.body.action.startsWith('change_')?{id:req.body.id,booking_id:req.body.booking_id,kind:req.body.kind,expected_revision:req.body.expected_revision,start_at:req.body.start_at,start_local:req.body.start_local,input:req.body.input,message_id:req.body.message_id,confirmed:req.body.confirmed===true}:req.body.action==='review_job_details'?{booking_id:req.body.id,confirmed:req.body.confirmed===true,expected_revision:req.body.expected_revision,message_id:req.body.message_id,firstName:req.body.firstName,instructions:req.body.instructions}:{id:req.body.id,confirmed:req.body.confirmed===true,evidence:req.body.evidence};
  const result=await operations.action({salonId:salon,conversationId:conversation},req.body.action,payload,data.user.id);
  res.json({success:true,enabled:true,...result});
 }catch(e){res.status(e.status||503).json({success:false,error:/^CLEANING_[A-Z_]+$/.test(e.code||'')?e.code:'CLEANING_REVIEW_UNAVAILABLE'});}});return r;
}
module.exports={createCleaningOperationsRouter};
