import test from 'node:test';
import assert from 'node:assert/strict';
import { getAdminDashboardStats } from '../src/admin/dashboard-repository.js';
import { disableUnusedFilesForOwner } from '../src/storage/file-cleanup.js';
import { persistIndexedFile } from '../src/storage/ingest-repository.js';
import { cacheGet, cached, clearCache } from '../src/utils/cache.js';
import { registerHomeFileActions } from '../src/bot/controllers/home-file-controller.js';

test('admin count distinguishes indexed and unlinked records, and explicit refresh bypasses cache',async()=>{
  clearCache();
  let count=6, calls=0;
  const pool={query:async sql=>{
    calls++;
    assert.match(sql,/AS files_unlinked/);
    for(const table of ['share_link_items','paid_file_links','paid_batch_items'])assert.ok(sql.includes(table));
    return {rows:[{files_active:count,files_unlinked:count}]};
  }};
  assert.equal((await getAdminDashboardStats(pool)).files_active,6);
  count=0;
  assert.equal((await getAdminDashboardStats(pool)).files_active,6);
  assert.equal((await getAdminDashboardStats(pool,{refresh:true})).files_active,0);
  assert.equal(calls,2);
});

test('confirmed cleanup updates only unlinked DB index rows, then invalidates bot and web counters',async()=>{
  clearCache();
  await cached('dashboard:admin-stats',60000,async()=>({files_active:6}));
  await cached('panel:overview:owner:1:7',60000,async()=>({counts:{files:6}}));
  const pool={query:async(sql,args)=>{
    assert.match(sql,/UPDATE files f/);
    assert.match(sql,/status = 'disabled'/);
    assert.match(sql,/uploaded_by = \$1/);assert.deepEqual(args,[42]);
    assert.equal((sql.match(/NOT EXISTS/g)||[]).length,3);
    return {rowCount:6};
  }};
  assert.equal(await disableUnusedFilesForOwner(pool,42),6);
  assert.equal(cacheGet('dashboard:admin-stats'),undefined);
  assert.equal(cacheGet('panel:overview:owner:1:7'),undefined);
});

test('successful indexing invalidates existing counts after transaction commit',async()=>{
  clearCache();
  await cached('dashboard:admin-stats',60000,async()=>({files_active:0}));
  const client={query:async(sql)=>{
    if(sql.includes('INSERT INTO files'))return {rows:[{id:1,file_code:'FILE01'}]};
    if(sql==='COMMIT')assert.ok(cacheGet('dashboard:admin-stats'));
    return {rows:[]};
  },release(){}};
  await persistIndexedFile({connect:async()=>client},1,{id:2},3,{},'FILE01',42);
  assert.equal(cacheGet('dashboard:admin-stats'),undefined);
});

test('cleanup error does not report an empty index or success',async()=>{
  const actions=new Map();let message='',alert=false,listCalls=0;
  registerHomeFileActions({action:(key,handler)=>actions.set(key,handler)},{
    getOwnerScope:()=>42,disableUnusedFilesForOwner:async()=>{throw Error('offline')},
    safeAnswer:async(_ctx,text,isAlert)=>{message=text;alert=isAlert;},
    showFiles:async()=>{listCalls++},
  });
  await actions.get('cc:files_clean_ok')({from:{id:42}});
  assert.match(message,/Cleanup failed/);assert.equal(alert,true);assert.equal(listCalls,0);
});
