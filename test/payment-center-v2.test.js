import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {authenticatedReceipt,normalizeReceiptSender,receiptMatchesPayment} from '../src/payments/receipt-security.js';
import {handleOwnerPaymentRoutes} from '../src/web/routes/payment-routes.js';

const sender='payments@bank.example';
const message=(header,from=sender)=>({envelope:{from:[{address:from}]},source:Buffer.from(header+'\r\nContent-Type: text/plain\r\n\r\nReceipt')});
test('receipt authentication rejects unknown, mismatched or unauthenticated senders',()=>{
  const valid='Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example';
  assert.equal(normalizeReceiptSender(' PAYMENTS@BANK.EXAMPLE '),sender);
  assert.equal(authenticatedReceipt(message(valid),sender),true);
  assert.equal(authenticatedReceipt(message(valid,'other@bank.example'),sender),false);
  assert.equal(authenticatedReceipt(message(valid),null),false);
  assert.equal(authenticatedReceipt(message('Authentication-Results: mx.google.com; dmarc=fail header.from=bank.example'),sender),false);
  assert.equal(authenticatedReceipt(message('Authentication-Results: mx.google.com; dmarc=pass header.from=other.example'),sender),false);
  assert.equal(authenticatedReceipt(message('Authentication-Results: attacker.example; dmarc=pass header.from=bank.example\r\n'+valid),sender),false);
});
test('receipt requires exact amount, UTR, time window and checkout binding',()=>{
  const now=Date.now(),session={id:7,created_at:new Date(now-60000),expires_at:new Date(now+60000),expected_amount_minor:101,metadata:{txnRef:'FS7'}};
  const r={amountMinor:101,utr:'123456789012',txnRef:'FS7',date:new Date(now-1000)};
  assert.equal(receiptMatchesPayment(r,session,null,now),true);
  assert.equal(receiptMatchesPayment({...r,txnRef:'FS8'},session,r.utr,now),false);
  assert.equal(receiptMatchesPayment({...r,txnRef:null},session,null,now),false);
  assert.equal(receiptMatchesPayment({...r,utr:null},session,null,now),false);
  assert.equal(receiptMatchesPayment({...r,amountMinor:100},session,null,now),false);
  assert.equal(receiptMatchesPayment({...r,date:new Date(now-61000)},session,null,now),false);
});
test('late receipt requires reference and recovery deadline',()=>{
  const now=Date.now(),session={id:7,created_at:new Date(now-3600000),expires_at:new Date(now-1200000),expected_amount_minor:101,metadata:{txnRef:'FS7'}};
  const r={amountMinor:101,utr:'123456789012',txnRef:'FS7',date:new Date(now-1000)};
  assert.equal(receiptMatchesPayment(r,session,null,now,true),true);
  assert.equal(receiptMatchesPayment({...r,txnRef:null},session,r.utr,now,true),false);
  assert.equal(receiptMatchesPayment(r,session,null,now+86400000,true),false);
});
test('payment config never returns app password and toggles require boolean',async()=>{
  let result;
  const context={pool:{},config:{},auth:{userId:1},req:{},res:{},method:'POST',sendJson:(_,status,body)=>result={status,body},readJsonBody:async()=>({receiptSender:sender,gmailAppPassword:'secret'}),saveFamPayConfig:async()=>({receiptSender:sender,gmailAppPassword:'secret',hasAppPassword:true,isConfigured:true})};
  await handleOwnerPaymentRoutes({...context,pathname:'/api/panel/owner/gateways/fampay/config'});
  assert.equal(result.status,200);assert.equal(result.body.fampay.receiptSender,sender);assert.equal(result.body.fampay.gmailAppPassword,undefined);
  await handleOwnerPaymentRoutes({...context,pathname:'/api/panel/owner/gateways/fampay/toggle',readJsonBody:async()=>({enabled:'false'})});
  assert.equal(result.status,400);
});
test('payment center renders balances, gateway configuration and page controls',()=>{
  const source=readFileSync(new URL('../src/web/public/app.js',import.meta.url),'utf8').split('(function bootstrap()')[0];
  const ctx={document:{getElementById:()=>({})},URL,localStorage:{getItem:()=>null},console};vm.createContext(ctx);vm.runInContext(source,ctx);
  const output=vm.runInContext(`state.user={isOwner:true};state.data.ownerPayments={rows:[{id:1,method:'fampay',purpose:'premium',status:'verified',amount_minor:1000,currency:'INR'}],fampay:{isConfigured:true,receiptSender:'payments@bank.example'},stars:{counts:{}},analytics:{totals:[{currency:'XTR',successful_minor:12}]},page:2,total:30,hasMore:true};renderOwnerPayments();`,ctx);
  assert.match(output,/Payment Center V2/);assert.match(output,/12 XTR/);assert.match(output,/data-payment-detail="1"/);assert.match(output,/Page 2/);assert.match(output,/payments@bank.example/);
});
