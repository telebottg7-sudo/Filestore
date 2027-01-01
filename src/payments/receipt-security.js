// Gmail's own top Authentication-Results must confirm the exact configured From domain.
export function normalizeReceiptSender(value) {
  const sender=String(value??'').trim().toLowerCase();
  if(!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(sender))throw new Error('Enter the exact authenticated payment receipt sender address.');
  return sender;
}
export function authenticatedReceipt(message, trustedSender) {
  if(!trustedSender||!message?.source)return false;
  const sender=String(trustedSender).toLowerCase();
  const from=message.envelope?.from??[];
  if(from.length!==1||String(from[0].address??'').toLowerCase()!==sender)return false;
  const raw=String(message.source),end=raw.search(/\r?\n\r?\n/);
  if(end<0)return false;
  const headers=raw.slice(0,end).replace(/\r?\n[ \t]+/g,' ');
  const matches=[...headers.matchAll(/^Authentication-Results:\s*([^\r\n]+)/gim)];
  if(!matches.length)return false;
  const result=matches[0][1];
  if(!/^mx\.google\.com\s*;/i.test(result))return false;
  const dmarc=result.match(/(?:^|;)\s*dmarc=pass\b[^;]*\bheader\.from=([a-z0-9.-]+)(?:\s|;|$)/i);
  return Boolean(dmarc&&dmarc[1].toLowerCase()===sender.split('@')[1]);
}
export function receiptMatchesPayment(receipt,session,submittedUtr=null,now=Date.now(),late=false) {
  if(!receipt?.utr||!/^\d{12}$/.test(receipt.utr)||Number(receipt.amountMinor)!==Number(session.expected_amount_minor))return false;
  const received=Date.parse(receipt.date),created=Date.parse(session.created_at),expires=Date.parse(session.expires_at);
  if(![received,created,expires].every(Number.isFinite)||received<created||received>now+60_000||now-received>(late?86400000:1200000))return false;
  const ref=session.metadata?.txnRef||'FS'+session.id;
  if(receipt.txnRef&&receipt.txnRef!==ref)return false;
  // Auto verification requires a unique checkout reference. UTR-only verification
  // is not accepted for expired sessions or a mismatched reference.
  if(late)return receipt.txnRef===ref&&received<=expires+86400000&&now<=expires+86400000&&(!submittedUtr||receipt.utr===submittedUtr);
  if(received>expires)return false;
  return receipt.txnRef===ref?(!submittedUtr||receipt.utr===submittedUtr):Boolean(submittedUtr&&receipt.utr===submittedUtr);
}
