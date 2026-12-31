// Called only after owner role authorization in api-router.
export async function handleDatabaseCenterRoutes({req,res,method,pathname,state,sendJson,readJsonBody}) {
  const base='/api/panel/owner/database';
  if(pathname!==base && !pathname.startsWith(base+'/'))return false;
  const reply=(status,body)=>{sendJson(res,status,body);return true;};
  const service=state.backupService;
  if(method==='GET'&&pathname===base) {
    const backup=service?await service.status():null;
    return reply(200,{database:state.database,activeDatabase:state.config?.activeDatabase??'primary',
      ecoMode:state.pool?.ecoMode===true,maintenanceMinutes:state.config?.ecoMaintenanceMinutes??30,
      runtimeStorage:state.deliveryManager?.getRuntimeHealthSummary?.().storage??null,
      backup,neonConsole:'https://console.neon.tech/'});
  }
  if(method==='POST'&&pathname===base+'/backup'){
    if(!service||!state.notifyTelegram)return reply(503,{error:'Backup service is not running.'});
    const status=await service.status();
    if(!status.enabled)return reply(400,{error:'Set backup channel and encryption key in deployment settings.'});
    if(status.busy)return reply(409,{error:'A database operation is already running.'});
    void service.backup(state.notifyTelegram).catch(()=>{});
    return reply(202,{ok:true});
  }
  if(method==='POST'&&[base+'/inspect',base+'/restore'].includes(pathname)){
    if(!service||!state.notifyTelegram)return reply(503,{error:'Backup service is not running.'});
    const body=await readJsonBody(req);
    const id=String(body.fileId??'').trim();
    if(!/^[A-Za-z0-9_-]{1,1024}$/.test(id))return reply(400,{error:'A valid Telegram manifest file ID is required.'});
    let manifest;
    try{manifest=await service.readManifest(state.notifyTelegram,id);}catch{return reply(400,{error:'Manifest authentication failed.'});}
    if(pathname.endsWith('/inspect'))return reply(200,{createdAt:manifest.createdAt,source:manifest.source,parts:manifest.parts.length,totalBytes:manifest.totalBytes});
    if(body.confirmation!=='CONFIRM')return reply(400,{error:'Type CONFIRM to restore to a fresh standby database.'});
    const status=await service.status();
    if(status.busy)return reply(409,{error:'A database operation is already running.'});
    if(!status.standbyConfigured||status.active!=='primary')return reply(400,{error:'Configure a distinct inactive standby database first.'});
    void service.restore(state.notifyTelegram,manifest).catch(()=>{});
    return reply(202,{ok:true});
  }
  return reply(404,{error:'Database operation not found.'});
}
