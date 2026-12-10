const express=require('express');
function createCleaningQuoteToolsRouter({tools,authenticateRetell,enabled=false}){
 const r=express.Router();r.post('/:name',(req,res,next)=>{res.set('Cache-Control','no-store');if(!enabled)return res.status(503).json({error:'CLEANING_TOOLS_DISABLED'});if(typeof authenticateRetell!=='function')return res.status(401).json({error:'CLEANING_TOOL_AUTH_REQUIRED'});authenticateRetell(req,res,next);},async(req,res)=>{try{res.json(await tools.execute(req.params.name,req.body));}catch(e){res.status(e.status||409).json({error:/^(?:CLEANING|GOOGLE)_[A-Z_]+$/.test(e.code||'')?e.code:'CLEANING_TOOL_UNAVAILABLE'});}});return r;
}
module.exports={createCleaningQuoteToolsRouter};
