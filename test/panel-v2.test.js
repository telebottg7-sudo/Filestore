import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { catalogOptions, pageFiles, pageLinks } from '../src/web/routes/catalog-page.js';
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
