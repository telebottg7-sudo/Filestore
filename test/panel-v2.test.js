import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { catalogOptions, pageFiles, pageLinks, countCatalogLinks } from '../src/web/routes/catalog-page.js';
import { deleteShareLink } from '../src/storage/share-links-repository.js';
import { cached, cacheGet } from '../src/utils/cache.js';
import { handleDatabaseCenterRoutes } from '../src/web/routes/database-center-routes.js';

test('catalog parameters are bounded and search stays literal',()=>{
  assert.deepEqual(catalogOptions(new URL('http://localhost/?page=-2&limit=1000&q=%25&tab=invalid')),{page:1,limit:100,q:'%',tab:'all'});
});
test('file page scopes creator and returns lookahead metadata',async()=>{
  const pool={query:async(sql,params)=>{assert.match(sql,/uploaded_by = \$4/);assert.deepEqual(params,['video',3,2,42]);return {rows:[{id:3},{id:2},{id:1}]};}};
  assert.deepEqual(await pageFiles(pool,42,{page:2,limit:2,q:'video'}),{rows:[{id:3},{id:2}],pagination:{page:2,limit:2,hasMore:true}});
});
test('paid catalog scopes both branches; owner sees all',async()=>{
  const pool={query:async(sql,params)=>{assert.doesNotMatch(sql,/FROM share_links s/);assert.match(sql,/p.created_by=\$4/);assert.match(sql,/b.created_by=\$4/);assert.deepEqual(params,["' OR 1=1",26,0,42]);return {rows:[]};}};
  await pageLinks(pool,42,{page:1,limit:25,q:"' OR 1=1",tab:'paid'});
  await pageLinks({query:async(sql,params)=>{assert.doesNotMatch(sql,/created_by=\$4/);assert.deepEqual(params,['',26,0]);return {rows:[]};}},null,{page:1,limit:25,q:'',tab:'all'});
});
test('database recovery requires explicit confirmation',async()=>{
  let result,restores=0;
  const service={readManifest:async()=>({createdAt:'2026-12-01',source:'primary',parts:[{}],totalBytes:12}),status:async()=>({enabled:true,standbyConfigured:true,active:'primary'}),restore:async()=>{restores++;}};
  const context={req:{},res:{},method:'POST',pathname:'/api/panel/owner/database/restore',state:{backupService:service,notifyTelegram:{}},sendJson:(_,code,body)=>{result={code,body}},readJsonBody:async()=>({fileId:'test',confirmation:'NO'})};
  await handleDatabaseCenterRoutes(context);assert.equal(result.code,400);assert.equal(restores,0);
  await handleDatabaseCenterRoutes({...context,readJsonBody:async()=>({fileId:'test',confirmation:'CONFIRM'})});assert.equal(result.code,202);assert.equal(restores,1);
});
test('owner and creator navigation and new views render with mock data',()=>{
  const source=readFileSync(new URL('../src/web/public/app.js',import.meta.url),'utf8').split('(function bootstrap()')[0];
  const sandbox={document:{getElementById:()=>({})},URL,localStorage:{getItem:()=>null},console};
  vm.createContext(sandbox);vm.runInContext(source,sandbox);
  const result=vm.runInContext(`
    state.user={isOwner:true,userId:42};state.token='test';
    state.data.overview={isOwner:true,ownerSummary:{},counts:{},overviewStats:{},system:{database:'connected'}};
    state.data.databaseCenter={database:'connected',activeDatabase:'primary',ecoMode:true,maintenanceMinutes:30,backup:{enabled:true,history:[],standbyConfigured:true,active:'primary'}};
    state.data.links={links:[{kind:'share',id:1,code:'abc',title:'Sample file',createdAt:'2026-12-01',isEnabled:true}],pagination:{page:2,hasMore:true}};
    const a=[renderOverview(),renderDatabaseCenter(),renderLinks(),getNavSections().flatMap(g=>g.items).some(i=>i.id==='owner_database')];
    state.user.isOwner=false;a.push(getNavSections().flatMap(g=>g.items).some(i=>i.id==='owner_database'));a;
  `,sandbox);
  assert.match(result[0],/Platform revenue/);assert.match(result[1],/Create backup/);assert.match(result[2],/Page 2/);assert.match(result[2],/Sample file/);assert.equal(result[3],true);assert.equal(result[4],false);
});

test('unfiltered catalog returns exact zero or mixed link counts; filters do not reset totals',async()=>{
  const mock=rows=>({query:async()=>({rows})});
  const options={page:1,limit:25,q:'',tab:'all'};
  assert.deepEqual((await pageLinks(mock([]),42,options)).counts,{shareLinks:0,paidLinks:0});
  assert.deepEqual((await pageLinks(mock([{kind:'share'},{kind:'paid_batch'}]),42,options)).counts,{shareLinks:1,paidLinks:1});
  assert.equal((await pageLinks(mock([]),42,{...options,tab:'paid'})).counts,null);
  assert.deepEqual(await countCatalogLinks({query:async(sql,args)=>{
    assert.match(sql,/p.created_by=\$1/);assert.deepEqual(args,[42]);
    return {rows:[{share_links:'2',paid_links:'1'}]};
  }},42),{shareLinks:2,paidLinks:1});
});
test('catalog and cleanup reference actual share link items, not nonexistent columns',async()=>{
  const sqls=[];
  const client={query:async(sql,params=[])=>{
    sqls.push(sql);
    if(sql.startsWith('SELECT id FROM share_links')) {assert.deepEqual(params,[7,42]);return {rows:[{id:7}]};}
    if(sql.startsWith('SELECT file_id FROM share_link_items'))return {rows:[{file_id:9}]};
    if(sql.startsWith('DELETE FROM share_links'))return {rows:[{id:7}]};
    return {rows:[]};
  },release(){}};
  const pool={connect:async()=>client,query:async(sql,params)=>{sqls.push(sql);return {rows:[],rowCount:0};}};
  await cached('panel:overview:creator:42:7',60000,async()=>({counts:{shareLinks:1}}));
  assert.equal((await deleteShareLink(pool,7,42)).id,7);
  assert.equal(cacheGet('panel:overview:creator:42:7'),undefined);
  await pageFiles(pool,42,{page:1,limit:25,q:''});
  assert.match(sqls.join(' '),/share_link_items WHERE link_id=\$1/);
  assert.doesNotMatch(sqls.join(' '),/sl\.file_id|sli\.share_link_id|RETURNING id,link_code,title,file_id/);
});
test('catalog load failure is not rendered as an empty successful result',()=>{
  const source=readFileSync(new URL('../src/web/public/app.js',import.meta.url),'utf8').split('(function bootstrap()')[0];
  const sandbox={document:{getElementById:()=>({})},URL,localStorage:{getItem:()=>null},console};
  vm.createContext(sandbox);vm.runInContext(source,sandbox);
  assert.match(vm.runInContext('state.user={isOwner:false};state.data.links=null;renderLinks()',sandbox),/Could not load catalog/);
  assert.match(vm.runInContext('state.data.links={links:[],pagination:{page:1,hasMore:false},counts:{shareLinks:0,paidLinks:0}};renderLinks()',sandbox),/No links yet/);
});
