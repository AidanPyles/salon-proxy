const express=require('express');
const {fail}=require('../services/cleaningPricing');
function createCleaningPricingRouter({supabase,service,enabledSalonIds=[],databaseProjectRef=null}){
 const r=express.Router(),enabled=new Set(enabledSalonIds);
 r.post('/cleaning-pricing',express.json({limit:'64kb'}),async(req,res)=>{try{
  if(!req.body||Buffer.byteLength(JSON.stringify(req.body))>65536)throw fail('CLEANING_BODY_LIMIT',413);
  const token=/^Bearer (\S+)$/.exec(req.get('authorization')||'');if(!token)throw fail('CLEANING_AUTH_REQUIRED',401);
  const {data,error}=await supabase.auth.getUser(token[1]);if(error||!data?.user)throw fail('CLEANING_AUTH_REQUIRED',401);
  const salon=req.body.salon_id;if(typeof salon!=='string'||! /^[0-9a-f-]{36}$/i.test(salon))throw fail('CLEANING_INVALID_SCOPE',400);
  const [admin,member]=await Promise.all([supabase.from('admin_users').select('id').eq('user_id',data.user.id).maybeSingle(),supabase.from('salon_users').select('salon_id').eq('user_id',data.user.id).eq('salon_id',salon).maybeSingle()]);
  if(admin.error||member.error)throw fail('CLEANING_AUTH_UNAVAILABLE',503);
  // Both administrator authority AND tenant membership are required.
  if(!member.data)throw fail('CLEANING_ADMIN_REQUIRED',403);
  if(!enabled.has(salon))return res.json({success:true,enabled:false});
  if(!admin.data)throw fail('CLEANING_ADMIN_REQUIRED',403);
  const result=await service.settings(salon,data.user.id,req.body.action,req.body);res.set('Cache-Control','no-store').json({success:true,enabled:true,database_project_ref:databaseProjectRef,...result});
 }catch(e){res.status(e.status||503).json({success:false,error:e.code||'CLEANING_UNAVAILABLE'});}});return r;
}
module.exports={createCleaningPricingRouter};
