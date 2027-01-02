import { postBotLog } from '../../bot/log-channel.js';

// Platform-owner withdrawal administration API routes.
export async function handleOwnerWithdrawalRoutes({ req, res, method, pathname, auth, pool, state, parsedUrl, sendJson, readJsonBody, listWithdrawalRequests, getWithdrawalRequestById, approveWithdrawalPaid, rejectWithdrawalRefund, notifyWithdrawalOutcome, buildWithdrawalUpiUri, generateWithdrawalQrDataUrl, logger }) {
  const respond = (...args) => { sendJson(...args); return true; };
        if (method === 'GET' && pathname === '/api/panel/owner/withdrawals') {
          const statusParam = parsedUrl.searchParams.get('status') || 'pending';
          const allowed = ['pending', 'paid', 'rejected', 'all'];
          const status = allowed.includes(statusParam) ? statusParam : 'pending';
          const data = await listWithdrawalRequests(pool, { status, limit: 50, offset: 0 });
          return respond(res, 200, {
            status,
            total: data.total,
            rows: data.rows.map((w) => {
              let upiUri = null;
              if (typeof buildWithdrawalUpiUri === 'function') {
                try {
                  upiUri = buildWithdrawalUpiUri(w, { username: w.username, firstName: w.first_name });
                } catch {}
              }
              return {
                id: w.id,
                userId: String(w.user_telegram_id),
                username: w.username ?? null,
                firstName: w.first_name ?? null,
                amountMinor: Number(w.amount_minor),
                currency: w.currency,
                upiId: w.upi_id,
                upiUri,
                status: w.status,
                payoutReference: w.payout_reference,
                adminNote: w.admin_note,
                createdAt: w.created_at,
                processedAt: w.processed_at,
              };
            }),
          });
        }

        const wdQrMatch = pathname.match(/^\/api\/panel\/owner\/withdrawals\/(\d+)\/qr$/);
        if (method === 'GET' && wdQrMatch) {
          const requestId = Number(wdQrMatch[1]);
          const row = await getWithdrawalRequestById(pool, requestId);
          if (!row) {
            return respond(res, 404, { error: 'Withdrawal request not found.' });
          }
          if(row.status!=='pending') return respond(res,409,{error:'Withdrawal is no longer pending.'});
          const qr = await generateWithdrawalQrDataUrl(row, { username: row.username, firstName: row.first_name });
          return respond(res, 200, {
            ok: true,
            withdrawalId: row.id,
            userId: String(row.user_telegram_id),
            username: row.username ?? null,
            firstName: row.first_name ?? null,
            amountMinor: Number(row.amount_minor),
            currency: row.currency,
            upiId: row.upi_id,
            upiUri: qr.upiUri,
            qrDataUrl: qr.qrDataUrl,
          });
        }
  
        const wdActionMatch = pathname.match(/^\/api\/panel\/owner\/withdrawals\/(\d+)\/(approve|reject)$/);
        if (method === 'POST' && wdActionMatch) {
          const requestId = Number(wdActionMatch[1]);
          const action = wdActionMatch[2];
          const body = await readJsonBody(req);
          if (action === 'approve') {
            const result = await approveWithdrawalPaid(pool, requestId, auth.userId, {
              payoutReference: body.payoutReference ? String(body.payoutReference).trim().slice(0, 80) : null,
              adminNote: body.adminNote ? String(body.adminNote).trim().slice(0, 200) : null,
            });
            if (state.notifyTelegram && result?.request) {
              void notifyWithdrawalOutcome(state.notifyTelegram, result.request, 'paid', logger).catch(() => {});
              void postBotLog(state.notifyTelegram, pool, {
                type: 'withdrawal_paid',
                withdrawalId: result.request.id,
                userId: result.request.user_telegram_id,
                amountMinor: result.request.amount_minor,
                currency: result.request.currency,
                payoutReference: result.request.payout_reference,
              }, logger).catch(() => {});
            }
            return respond(res, 200, { ok: true, withdrawal: result.request });
          }
          const result = await rejectWithdrawalRefund(pool, requestId, auth.userId, {
            adminNote: body.adminNote ? String(body.adminNote).trim().slice(0, 200) : null,
          });
          if (state.notifyTelegram && result?.request) {
            void notifyWithdrawalOutcome(state.notifyTelegram, result.request, 'rejected', logger).catch(() => {});
            void postBotLog(state.notifyTelegram, pool, {
              type: 'withdrawal_rejected',
              withdrawalId: result.request.id,
              userId: result.request.user_telegram_id,
              amountMinor: result.request.amount_minor,
              currency: result.request.currency,
              reason: result.request.admin_note,
            }, logger).catch(() => {});
          }
          return respond(res, 200, { ok: true, withdrawal: result.request });
        }
  return false;
}
