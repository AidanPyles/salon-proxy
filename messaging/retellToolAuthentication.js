const {createHmac,timingSafeEqual}=require('node:crypto');
// Same signed raw-body contract as the existing sales-backend middleware.
// Tests compare both implementations; no parsed-JSON reserialization is signed.
function createRetellToolAuthentication({apiKey,now=Date.now}){return (req,res,next)=>{
 const raw=req.rawBody,signature=req.get('x-retell-signature')||'',m=/^v=(\d+),d=([a-fA-F0-9]{64})$/.exec(signature);
 if(!apiKey||typeof raw!=='string'||Buffer.byteLength(raw)>16384||!m||!Number.isSafeInteger(Number(m[1]))||Math.abs(now()-Number(m[1]))>300000)return res.status(401).json({error:'CLEANING_TOOL_AUTH_REQUIRED'});
 const expected=createHmac('sha256',apiKey).update(raw+m[1]).digest(),actual=Buffer.from(m[2],'hex');
 if(!timingSafeEqual(expected,actual))return res.status(401).json({error:'CLEANING_TOOL_AUTH_REQUIRED'});
 next();
};}
module.exports={createRetellToolAuthentication};
