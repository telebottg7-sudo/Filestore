import { notifyCreatorSale } from '../../wallet/notifications.js';
import { emitPaymentLog } from '../../bot/log-channel.js';
// Owner authorization is enforced by the router before invoking this module.
export async function handleOwnerPaymentRoutes({req,res,method,pathname,auth,pool,config,state,parsedUrl,sendJson,readJsonBody,searchPaymentTransactions,listPaymentTransactions,listPaymentMethods,applyVerifiedPayment,adminIds,disablePaymentMethod,enableFamPay,enableTelegramStars,loadFamPayConfig,saveFamPayConfig,testFamPayImapConnection,loadStarsConfig,testTelegramStars,verifyFamPaySession,listExpiredPaymentSessions,listPaymentRecoveryFailures,getPaymentTransactionDetail,getPaymentAnalytics}) {
  const reply=(status,body)=>{sendJson(res,status,body);return true;};
  const cleanConfig=fp=>({gmailEmail:fp.gmailEmail,upiId:fp.upiId,merchantName:fp.merchantName,receiptSender:fp.receiptSender,hasAppPassword:fp.hasAppPassword,isConfigured:fp.isConfigured,isEnabled:fp.isEnabled,setupStatus:fp.setupStatus,lastTestStatus:fp.lastTestStatus});
  if(method==='GET'&&pathname==='/api/panel/owner/payments'){
    const q=(parsedUrl.searchParams.get('q')||'').trim().slice(0,128);
    const status=(parsedUrl.searchParams.get('status')||'all').trim();
    const page=Math.max(1,Math.min(100000,Math.trunc(Number(parsedUrl.searchParams.get('page'))||1)));
    const limit=10;
    const [result,methods,fp,stars,expired,recovery,analytics]=await Promise.all([
      q?searchPaymentTransactions(pool,q,limit,(page-1)*limit):listPaymentTransactions(pool,{limit,offset:(page-1)*limit,status}),
      listPaymentMethods(pool),loadFamPayConfig(pool,config.tokenEncryptionKey),loadStarsConfig(pool),
      listExpiredPaymentSessions(pool,20),listPaymentRecoveryFailures(pool,20),getPaymentAnalytics(pool),
    ]);
    return reply(200,{total:result.total,rows:result.rows,page,limit,hasMore:page*limit<result.total,
      paymentMethods:methods.map(m=>({method:m.method,isEnabled:Boolean(m.is_enabled),lastTestStatus:m.last_test_status,updatedAt:m.updated_at,setupStatus:m.setup_status})),
      fampay:cleanConfig(fp),stars:{isEnabled:stars.isEnabled,isConfigured:stars.isConfigured,counts:stars.counts,lastTestStatus:stars.lastTestStatus},
      expiredSessions:expired,recoveryFailures:recovery,analytics});
  }
  if(method==='POST'&&pathname==='/api/panel/owner/gateways/fampay/config'){
    const body=await readJsonBody(req),updates={};
    for(const key of ['gmailEmail','upiId','merchantName','receiptSender','gmailAppPassword'])if(typeof body[key]==='string'&&body[key].trim())updates[key]=body[key].trim();
    if(!Object.keys(updates).length)return reply(400,{error:'No configuration changes supplied.'});
    const saved=await saveFamPayConfig(pool,config,updates,auth.userId);
    return reply(200,{ok:true,fampay:cleanConfig(saved)});
  }
  const test=pathname.match(/^\/api\/panel\/owner\/gateways\/(fampay|telegram_stars)\/test$/);
  if(method==='POST'&&test){
    if(test[1]==='fampay')await testFamPayImapConnection(pool,config);
    else{if(!state.notifyTelegram)return reply(503,{error:'Telegram is unavailable.'});await testTelegramStars(state.notifyTelegram,pool);}
    return reply(200,{ok:true});
  }
  const detail=pathname.match(/^\/api\/panel\/owner\/payments\/(\d+)$/);
  if(method==='GET'&&detail){
    const result=await getPaymentTransactionDetail(pool,Number(detail[1]));
    if(!result)return reply(404,{error:'Transaction not found.'});
    const t=result.transaction;
    return reply(200,{transaction:{id:t.id,userId:t.user_telegram_id,method:t.method,purpose:t.purpose,status:t.status,amountMinor:t.amount_minor,currency:t.currency,externalId:t.external_transaction_id,utr:t.utr,sessionId:t.session_id,verifiedAt:t.verified_at,appliedAt:t.applied_at},events:result.events.map(e=>({id:e.id,type:e.event_type,status:e.processing_status,receivedAt:e.received_at}))});
  }
  const recheck=pathname.match(/^\/api\/panel\/owner\/payments\/sessions\/(\d+)\/recheck$/);
  if(method==='POST'&&recheck){
    const body=await readJsonBody(req);
    const result=await verifyFamPaySession(pool,config,Number(recheck[1]),{submittedUtr:body.utr||null});
    return reply(200,{status:result.status,transactionId:result.transactionId??null});
  }
  const reconcile=pathname.match(/^\/api\/panel\/owner\/payments\/(\d+)\/reconcile$/);
  if(method==='POST'&&reconcile){
    const result=await applyVerifiedPayment(pool,Number(reconcile[1]),{adminIds});
    if(result.applied && result.creatorCredit && state.notifyTelegram) void notifyCreatorSale(state.notifyTelegram,result.creatorCredit).catch(()=>{});
    if(result.applied && !result.alreadyApplied && state.notifyTelegram) void emitPaymentLog(state.notifyTelegram,pool,result).catch(()=>{});
    return reply(200,{ok:true,result});
  }
  const toggle=pathname.match(/^\/api\/panel\/owner\/gateways\/(fampay|telegram_stars)\/toggle$/);
  if(method==='POST'&&toggle){
    const gw=toggle[1],body=await readJsonBody(req);
    if(typeof body.enabled!=='boolean')return reply(400,{error:'Enabled must be true or false.'});
    if(!body.enabled){const row=await disablePaymentMethod(pool,gw,auth.userId);return reply(200,{ok:true,method:gw,isEnabled:Boolean(row?.is_enabled)});}
    if(gw==='fampay')await enableFamPay(pool,config,auth.userId);else await enableTelegramStars(pool,auth.userId);
    return reply(200,{ok:true,method:gw,isEnabled:true});
  }
  return false;
}
