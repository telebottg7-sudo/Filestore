// Scoped aggregates: never derive audience totals from the capped directory list.
export async function loadCreatorOverviewData(pool,userId) {
  const id=Number(userId);
  if(!Number.isSafeInteger(id)||id<=0)throw new Error('Invalid creator ID');
  const [audience,paid]=await Promise.all([
    pool.query(`SELECT
      (SELECT COUNT(DISTINCT a.telegram_user_id)::int FROM delivery_bot_user_activity a
        JOIN delivery_bots d ON d.id=a.delivery_bot_id WHERE d.owner_telegram_id=$1) AS bot_users,
      (SELECT COUNT(DISTINCT m.user_telegram_id)::int FROM premium_memberships m
        WHERE m.owner_telegram_id=$1 AND m.status='active' AND m.starts_at<=NOW()
        AND (m.expires_at IS NULL OR m.expires_at>NOW())) AS active_premium`,[id]).catch(()=>null),
    pool.query(`SELECT * FROM (
      (SELECT p.id,'paid_file'::text AS kind,COALESCE(NULLIF(f.file_name,''),p.public_code) AS title,p.created_at
       FROM paid_file_links p JOIN files f ON f.id=p.file_id WHERE p.created_by=$1 ORDER BY p.created_at DESC,p.id DESC LIMIT 5)
      UNION ALL
      (SELECT b.id,'paid_batch'::text AS kind,COALESCE(NULLIF(b.title,''),b.public_code) AS title,b.created_at
       FROM paid_batch_links b WHERE b.created_by=$1 ORDER BY b.created_at DESC,b.id DESC LIMIT 5)
    ) recent ORDER BY created_at DESC,kind,id DESC LIMIT 5`,[id]).catch(()=>null)
  ]);
  const row=audience?.rows?.[0];
  return {
    botUsers:row?.bot_users==null?null:Number(row.bot_users),
    activePremium:row?.active_premium==null?null:Number(row.active_premium),
    paidLinks:paid?.rows??[],
  };
}

export function mergeCreatorActivity({files=[],shareLinks=[],paidLinks=[],ledger=[],withdrawals=[]}={}) {
  return [
    ...files.map(f=>({kind:'file',title:'File indexed',detail:f.file_name||f.file_code||'Media file',createdAt:f.created_at})),
    ...shareLinks.map(r=>({kind:'link',title:'Free link created',detail:r.title||r.primary_file_name||r.link_code,createdAt:r.created_at})),
    ...paidLinks.map(r=>({kind:'link',title:r.kind==='paid_batch'?'Paid batch created':'Paid link created',detail:r.title,createdAt:r.created_at})),
    ...ledger.filter(e=>!String(e.entry_type).startsWith('withdrawal_')).map(e=>({kind:'wallet',title:e.entry_type==='sale_credit'?'Earnings credited':e.entry_type==='referral_credit'?'Referral credited':'Wallet activity',detail:e.note||e.reference_code||e.entry_type,amountMinor:Number(e.amount_minor),currency:e.currency||'INR',createdAt:e.created_at})),
    ...withdrawals.map(w=>({kind:'withdrawal',title:w.status==='paid'?'Withdrawal paid':w.status==='rejected'?'Withdrawal rejected':'Withdrawal requested',detail:String(w.status||'pending'),amountMinor:Number(w.amount_minor),currency:w.currency||'INR',status:w.status,createdAt:w.processed_at||w.created_at})),
  ].filter(item=>item.createdAt&&Number.isFinite(Date.parse(item.createdAt))).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)).slice(0,6);
}
