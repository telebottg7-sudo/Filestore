import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {loadCreatorOverviewData,mergeCreatorActivity} from '../src/web/routes/creator-overview-data.js';
import {handleWalletRoutes} from '../src/web/routes/wallet-routes.js';

test('creator audience counts are distinct and scoped, paid activity is bounded and scoped',async()=>{
  const seen=[];
  const pool={query:async(sql,params)=>{
    seen.push({sql,params});assert.deepEqual(params,[42]);
    if(sql.includes('delivery_bot_user_activity')){
      assert.match(sql,/COUNT\(DISTINCT a.telegram_user_id\)/);assert.match(sql,/d.owner_telegram_id=\$1/);
      assert.match(sql,/COUNT\(DISTINCT m.user_telegram_id\)/);assert.match(sql,/m.owner_telegram_id=\$1/);
      assert.match(sql,/m.expires_at>NOW\(\)/);
      return {rows:[{bot_users:512,active_premium:27}]};
    }
    assert.match(sql,/p.created_by=\$1/);assert.match(sql,/b.created_by=\$1/);assert.match(sql,/LIMIT 5/);
    return {rows:[{kind:'paid_file',title:'Example'}]};
  }};
  assert.deepEqual(await loadCreatorOverviewData(pool,42),{botUsers:512,activePremium:27,paidLinks:[{kind:'paid_file',title:'Example'}]});
  assert.equal(seen.length,2);
});
test('missing audience aggregates remain unknown rather than zero',async()=>{
  const result=await loadCreatorOverviewData({query:async()=>{throw Error('unavailable')}},42);
  assert.equal(result.botUsers,null);assert.equal(result.activePremium,null);assert.deepEqual(result.paidLinks,[]);
});
test('creator activity includes paid links and preserves currency, signs and withdrawal status',()=>{
  const activity=mergeCreatorActivity({paidLinks:[{kind:'paid_batch',title:'Sample batch',created_at:'2026-12-31'}],
    ledger:[{entry_type:'sale_credit',currency:'XTR',amount_minor:7,created_at:'2026-12-30'},{entry_type:'adjustment',currency:'INR',amount_minor:-200,created_at:'2026-12-29'},{entry_type:'withdrawal_hold',currency:'INR',amount_minor:-500,created_at:'2026-12-28'}],
    withdrawals:[{status:'paid',amount_minor:500,currency:'INR',created_at:'2026-12-27',processed_at:'2026-12-31T10:00:00Z'}]});
  assert.deepEqual(activity.map(a=>a.title),['Withdrawal paid','Paid batch created','Earnings credited','Wallet activity']);
  assert.equal(activity[2].currency,'XTR');assert.equal(activity[2].amountMinor,7);assert.equal(activity[3].amountMinor,-200);
});
test('wallet endpoint reports Stars separately from INR',async()=>{
  let result;
  await handleWalletRoutes({method:'GET',pathname:'/api/panel/wallet',auth:{userId:42},pool:{},state:{},res:{},sendJson:(_,status,body)=>result={status,body},getCreatorWalletSummary:async()=>({inrWallet:{available_minor:1200},xtrWallet:{available_minor:7,locked_minor:3,total_earned_minor:10},recentLedger:[],recentWithdrawals:[]}),getUserReferralSummary:async()=>null,getPlatformFeeSettings:async()=>null,MIN_WITHDRAWAL_INR_MINOR:100});
  assert.equal(result.status,200);assert.equal(result.body.wallet.availableMinor,1200);assert.deepEqual(result.body.starsWallet,{availableMinor:7,lockedMinor:3,totalEarnedMinor:10});
});
test('creator studio renders real scoped metrics, active storage, Stars and signed activity, not owner tools',()=>{
  const source=readFileSync(new URL('../src/web/public/app.js',import.meta.url),'utf8').split('(function bootstrap()')[0];
  const sandbox={document:{getElementById:()=>({})},URL,localStorage:{getItem:()=>null},console};
  vm.createContext(sandbox);vm.runInContext(source,sandbox);
  const result=vm.runInContext(`
    state.user={isOwner:false,userId:42,firstName:'Sample'};
    state.data.overview={isOwner:false,botUsername:'samplebot',counts:{files:100,shareLinks:12,paidLinks:2,botUsers:512,activePremium:27,storageChannels:4,activeStorageChannels:1,activeForceSubChannels:2,activePlans:1},wallet:{availableMinor:1000,xtrAvailableMinor:17,xtrEarnedMinor:24,xtrLockedMinor:7},deliveryBots:{total:1,running:1,primaryUsername:'samplebot'},toggles:{forceSubEnabled:true},recentActivity:[{kind:'wallet',title:'Earnings credited',currency:'XTR',amountMinor:7,createdAt:'2026-12-30'},{kind:'wallet',title:'Wallet activity',currency:'INR',amountMinor:-200,createdAt:'2026-12-29'}]};
    renderOverview();
  `,sandbox);
  assert.match(result,/Creator Studio/);assert.match(result,/Indexed Files/);assert.match(result,/data-catalog-tab="files"/);
  assert.match(result,/512/);assert.match(result,/27/);assert.match(result,/1 active storage/);assert.match(result,/17 <span>Stars/);
  assert.match(result,/\+7 XTR/);assert.match(result,/-2.00 INR/);
  assert.match(result,/Creator Setup Checklist/);assert.match(result,/https:\/\/t.me\/samplebot/);assert.doesNotMatch(result,/Database center|Platform revenue/);
});
