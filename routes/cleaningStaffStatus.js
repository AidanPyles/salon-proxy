const express=require('express');
// Same canonical public-URL signature verification as customer messaging.
function createStaffStatusRouter({security,notifications,repository,enabledSalonIds=[],verifyProviderMessage}){
 const r=express.Router(),allowed=new Set(enabledSalonIds);
 r.post('/cleaning-staff-status',express.urlencoded({extended:false,limit:'16kb'}),security.signature,async(req,res)=>{
  try{const salon=req.query.inbox_salon,id=req.query.inbox_operation;
   if(!allowed.has(salon))return res.sendStatus(404);
   if(!/^[0-9a-f-]{36}$/i.test(id||''))return res.sendStatus(400);
   const n=await repository.action(salon,'context',{id});
   // Signed callback alone must not bind an unrelated SID to an uncertain intent.
   // Read-only provider matching checks account, destination, sender AND body.
   if(!verifyProviderMessage||!await verifyProviderMessage(n,req.body))return res.sendStatus(409);
   await notifications.callback({salonId:salon,id,sid:req.body.MessageSid,status:req.body.MessageStatus});res.sendStatus(204);
  }catch{res.status(503).json({error:'CLEANING_STAFF_STATUS_UNRESOLVED'});}
 });return r;
}
module.exports={createStaffStatusRouter};
