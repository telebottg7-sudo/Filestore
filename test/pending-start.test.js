import test from 'node:test';
import assert from 'node:assert/strict';
import { createPendingStarts, readStartPayload } from '../src/bot/pending-start.js';
test('start continuation matches user, owner and prompt, expires, and is single-use', () => {
  let time=0;
  const pending=createPendingStarts({now:()=>time,ttlMs:100,limit:2});
  pending.remember(1,{payload:'s_abc',ownerScope:4,messageId:8});
  assert.equal(pending.take(2,8,4),null);
  assert.equal(pending.take(1,7,4),null);
  assert.equal(pending.take(1,8,5),null);
  assert.equal(pending.take(1,8,4).payload,'s_abc');
  assert.equal(pending.take(1,8,4),null);
  pending.remember(1,{payload:'ref_test',messageId:9});
  time=101;
  assert.equal(pending.get(1),null);
  assert.equal(readStartPayload({message:{text:'/start@Bot ref_test'}}),'ref_test');
  assert.equal(readStartPayload({message:{text:'/help'}}),null);
});
