// Customer display only. Scheduling and approval continue to use saved instants
// and immutable terms. Never use a displayed date as booking authorization.
const TIME_ZONE='America/Los_Angeles';
function appointmentLabel(start,timeZone=TIME_ZONE){
 return new Intl.DateTimeFormat('en-US',{timeZone,month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(start)).replace(':00','');
}
function durationLabel(minutes){
 const hours=Math.floor(minutes/60),rest=minutes%60;
 return [hours?`${hours} ${hours===1?'hour':'hours'}`:'',rest?`${rest} min`:''].filter(Boolean).join(' ');
}
function moneyLabel(cents){return new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:cents%100?2:0}).format(cents/100);}
module.exports={TIME_ZONE,appointmentLabel,durationLabel,moneyLabel};
