import {
  normalizeUpiId,
  normalizeMerchantName,
  buildUpiPaymentUri,
  generateUpiQrBuffer,
  generateUpiQrDataUrl,
} from '../payments/fampay.js';

export function buildWithdrawalUpiUri(withdrawal, payeeInfo = {}) {
  const upiId = normalizeUpiId(withdrawal?.upi_id ?? withdrawal?.upiId);
  const amountMinor = Number(withdrawal?.amount_minor ?? withdrawal?.amountMinor);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new Error('Withdrawal amount must be a positive integer to generate UPI QR.');
  }
  const currency = String(withdrawal?.currency || 'INR').toUpperCase();
  if (currency !== 'INR') {
    throw new Error('UPI QR is only supported for INR withdrawals.');
  }
  const idPart = withdrawal?.id ? String(withdrawal.id) : '';
  const rawName = payeeInfo?.firstName || payeeInfo?.first_name || payeeInfo?.username || 'Creator';
  const merchantName = normalizeMerchantName(rawName);
  const txnNote = idPart ? `Withdrawal #${idPart}` : 'Creator Withdrawal';
  const txnRef = idPart ? `WD${idPart}` : 'WDPAYOUT';

  return buildUpiPaymentUri({
    upiId,
    merchantName,
    amountMinor,
    txnNote,
    txnRef,
  });
}

export async function generateWithdrawalQrBuffer(withdrawal, payeeInfo = {}) {
  const upiUri = buildWithdrawalUpiUri(withdrawal, payeeInfo);
  const qrBuffer = await generateUpiQrBuffer(upiUri);
  return { upiUri, qrBuffer };
}

export async function generateWithdrawalQrDataUrl(withdrawal, payeeInfo = {}) {
  const upiUri = buildWithdrawalUpiUri(withdrawal, payeeInfo);
  const qrDataUrl = await generateUpiQrDataUrl(upiUri);
  return { upiUri, qrDataUrl };
}
