import test from 'node:test';
import assert from 'node:assert/strict';
import { getAutoDeleteMinutes, getCreatorBotAutoDeleteConfig, setCreatorBotAutoDeleteMinutes, validateCreatorAutoDeleteMinutes } from '../src/delivery/auto-delete-repository.js';
import { finishDelivery } from '../src/delivery/repository.js';
import { handleDeliveryBotRoutes } from '../src/web/routes/delivery-bot-routes.js';

function fakePool() {
  const bots = new Map([
    [1,{id:1,username:'alpha_bot',owner:101,auto_delete_minutes:null}],
    [2,{id:2,username:'beta_bot',owner:202,auto_delete_minutes:null}],
    [3,{id:3,username:'platform_bot',owner:null,auto_delete_minutes:null}],
    [4,{id:4,username:'alpha_second_bot',owner:101,auto_delete_minutes:null}],
  ]);
  const scheduled=[];
  let global=15;
  async function query(sql, params=[]) {
    const n=sql.replace(/\s+/g,' ').trim();
    if (n.startsWith('UPDATE delivery_bots SET auto_delete_minutes')) {
      assert.match(n,/WHERE id = \$1 AND owner_telegram_id = \$2/);
      const row=bots.get(params[0]);
      if (!row || row.owner!==params[1]) return {rows:[],rowCount:0};
      row.auto_delete_minutes=params[2];
      return {rows:[{...row,global_minutes:String(global)}],rowCount:1};
    }
    if(n.startsWith('SELECT id, username, auto_delete_minutes')) {
      assert.match(n,/WHERE id = \$1 AND owner_telegram_id = \$2/);
      const row=bots.get(params[0]);
      return {rows:row && row.owner===params[1]?[{...row,global_minutes:String(global)}]:[]};
    }
    if(n.startsWith('SELECT COALESCE(')) {
      assert.match(n,/owner_telegram_id IS NOT NULL/);
      const row=bots.get(params[0]);
      return {rows:[{setting_value:String(row?.owner!=null ? row.auto_delete_minutes??global : global)}]};
    }
    if(n.startsWith('SELECT setting_value FROM delivery_settings')) return {rows:[{setting_value:String(global)}]};
    if(n.startsWith('INSERT INTO scheduled_message_deletions')) scheduled.push(params);
    if(n.startsWith('SELECT id FROM delivery_jobs')) return {rows:[{id:1}],rowCount:1};
    return {rows:[],rowCount:1};
  }
  return {query,connect:async()=>({query,release(){}}),scheduled,setGlobal(n){global=n;}};
}

test('per-bot custom timers, explicit OFF and inheritance are isolated by creator and bot', async () => {
  const pool=fakePool();
  assert.equal((await getCreatorBotAutoDeleteConfig(pool,1,101)).effectiveMinutes,15);
  assert.equal(await getCreatorBotAutoDeleteConfig(pool,1,202),null);
  assert.equal(await setCreatorBotAutoDeleteMinutes(pool,1,202,60),null);
  assert.equal(await setCreatorBotAutoDeleteMinutes(pool,3,101,60),null);
  await assert.rejects(()=>setCreatorBotAutoDeleteMinutes(pool,1,null,15),/Invalid creator/);
  await setCreatorBotAutoDeleteMinutes(pool,1,101,5);
  await setCreatorBotAutoDeleteMinutes(pool,2,202,0);
  assert.equal(await getAutoDeleteMinutes(pool,1),5);
  assert.equal(await getAutoDeleteMinutes(pool,2),0);
  assert.equal(await getAutoDeleteMinutes(pool,3),15);
  assert.equal(await getAutoDeleteMinutes(pool,4),15);
  pool.setGlobal(30);
  assert.equal(await getAutoDeleteMinutes(pool,1),5);
  assert.equal(await getAutoDeleteMinutes(pool,2),0);
  assert.equal(await getAutoDeleteMinutes(pool,4),30);
  assert.equal((await setCreatorBotAutoDeleteMinutes(pool,1,101,null)).effectiveMinutes,30);
  for(const value of [-1,2821,1.5,'15',undefined,NaN]) assert.throws(()=>validateCreatorAutoDeleteMinutes(value));
});

test('delivery completion schedules the actual bot timer, not a global timer, and OFF skips scheduling', async () => {
  const pool=fakePool();
  await setCreatorBotAutoDeleteMinutes(pool,1,101,5);
  await setCreatorBotAutoDeleteMinutes(pool,2,202,0);
  const claim={jobId:1,attemptId:2,itemId:3,requesterTelegramId:123};
  await finishDelivery(pool,claim,99,'@alpha_bot',1);
  await finishDelivery(pool,claim,100,'@beta_bot',2);
  await finishDelivery(pool,claim,101,'@platform_bot',3);
  assert.deepEqual(pool.scheduled,[['@alpha_bot',123,99,5],['@platform_bot',123,101,15]]);
  await setCreatorBotAutoDeleteMinutes(pool,1,101,30);
  assert.equal(pool.scheduled[0][3],5);
});

test('web timer endpoint denies cross-creator access and validates update values',async()=>{
  const pool=fakePool();
  async function call(method,botId,ownerScope,minutes, isOwner=false) {
    let response;
    const handled=await handleDeliveryBotRoutes({
      req:{},res:{},method,pathname:'/api/panel/bots/'+botId+'/auto-delete',
      auth:{userId:ownerScope,isOwner},ownerScope,pool,
      sendJson:(_res,status,body)=>{response={status,body}},
      readJsonBody:async()=>({minutes}),
    });
    assert.equal(handled,true);
    return response;
  }
  assert.equal((await call('GET',1,202)).status,404);
  assert.equal((await call('PUT',1,202,5)).status,404);
  assert.equal((await call('PUT',1,101,2821)).status,400);
  assert.equal((await call('PUT',1,101,undefined)).status,400);
  assert.equal((await call('PUT',3,null,5,true)).status,403);
  assert.equal((await call('PUT',1,101,0)).body.effectiveMinutes,0);
  assert.equal((await call('PUT',1,101,null)).body.effectiveMinutes,15);
});
