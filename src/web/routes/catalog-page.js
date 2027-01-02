// Parameterized, bounded pages. A look-ahead row avoids expensive total counts on each search.
export function catalogOptions(url) {
  const params=url.searchParams;
  const page=Math.max(1,Math.min(100000,Math.trunc(Number(params.get('page'))||1)));
  const limit=Math.max(1,Math.min(100,Math.trunc(Number(params.get('limit'))||25)));
  const q=String(params.get('q')||'').trim().slice(0,160);
  const tab=['all','share','paid'].includes(params.get('tab'))?params.get('tab'):'all';
  return {page,limit,q,tab};
}
export async function pageFiles(pool,ownerId,{page,limit,q}) {
  const params=[q,limit+1,(page-1)*limit];
  const scope=ownerId==null?'': 'AND f.uploaded_by = $4';
  if(ownerId!=null)params.push(Number(ownerId));
  const {rows}=await pool.query(`WITH page AS (
    SELECT f.id,f.file_code,f.file_name,f.file_type,f.file_size,f.created_at FROM files f
    WHERE f.status='active' ${scope} AND ($1='' OR POSITION(LOWER($1) IN LOWER(CONCAT_WS(' ',f.file_code,f.file_name,f.file_type)))>0)
    ORDER BY f.created_at DESC,f.id DESC LIMIT $2 OFFSET $3
  )
  SELECT p.*,
    ((SELECT COUNT(*)::int FROM share_link_items sli WHERE sli.file_id=p.id)+
     (SELECT COUNT(*)::int FROM paid_file_links pfl WHERE pfl.file_id=p.id)+
     (SELECT COUNT(*)::int FROM paid_batch_items pbi WHERE pbi.file_id=p.id)) AS link_count
  FROM page p ORDER BY p.created_at DESC,p.id DESC`,params);
  return {rows:rows.slice(0,limit),pagination:{page,limit,hasMore:rows.length>limit}};
}
// The same tenant scope and link population as the unfiltered catalog.
export async function countCatalogLinks(pool,ownerId) {
  const scope=ownerId==null?'':' WHERE created_by=$1';
  const params=ownerId==null?[]:[Number(ownerId)];
  const {rows}=await pool.query(`SELECT
    (SELECT COUNT(*)::int FROM share_links${scope}) AS share_links,
    ((SELECT COUNT(*) FROM paid_file_links p JOIN files f ON f.id=p.file_id${ownerId==null?'':' WHERE p.created_by=$1'})+
     (SELECT COUNT(*) FROM paid_batch_links${scope}))::int AS paid_links`,params);
  return {shareLinks:Number(rows[0]?.share_links??0),paidLinks:Number(rows[0]?.paid_links??0)};
}
export async function pageLinks(pool,ownerId,{page,limit,q,tab}) {
  const params=[q,limit+1,(page-1)*limit];
  const scoped=ownerId!=null;
  if(scoped)params.push(Number(ownerId));
  const free=`SELECT 'share'::text AS kind,s.id,s.link_code AS code,COALESCE(NULLIF(s.title,''),(SELECT NULLIF(f.file_name,'') FROM share_link_items i JOIN files f ON f.id=i.file_id WHERE i.link_id=s.id ORDER BY i.position LIMIT 1),s.link_code) AS title,s.link_type::text AS link_type,NULL::bigint AS price_minor,NULL::text AS currency,s.is_enabled,s.expires_at,s.max_claims,s.claim_count,s.created_at FROM share_links s ${scoped?'WHERE s.created_by=$4':''}`;
  const paidFile=`SELECT 'paid_file'::text,p.id,p.public_code,COALESCE(NULLIF(f.file_name,''),p.public_code),'single'::text,p.price_minor,p.currency::text,p.is_enabled,p.expires_at,NULL::integer,NULL::integer,p.created_at FROM paid_file_links p JOIN files f ON f.id=p.file_id ${scoped?'WHERE p.created_by=$4':''}`;
  const paidBatch=`SELECT 'paid_batch'::text,b.id,b.public_code,COALESCE(NULLIF(b.title,''),b.public_code),'batch'::text,b.price_minor,b.currency::text,b.is_enabled,b.expires_at,NULL::integer,NULL::integer,b.created_at FROM paid_batch_links b ${scoped?'WHERE b.created_by=$4':''}`;
  const union=tab==='share'?free:tab==='paid'?[paidFile,paidBatch].join(' UNION ALL '):[free,paidFile,paidBatch].join(' UNION ALL ');
  // Every branch has aliases, even when the free branch is absent.
  const {rows}=await pool.query(`WITH candidates(kind,id,code,title,link_type,price_minor,currency,is_enabled,expires_at,max_claims,claim_count,created_at) AS (${union}), page AS (
    SELECT * FROM candidates WHERE $1='' OR POSITION(LOWER($1) IN LOWER(CONCAT_WS(' ',title,code,kind,link_type)))>0
    ORDER BY created_at DESC,kind,id DESC LIMIT $2 OFFSET $3
  )
  SELECT p.*,
    (SELECT COUNT(*)::int FROM link_open_events e WHERE e.link_kind=p.kind AND e.link_id=p.id) AS view_count,
    CASE p.kind WHEN 'share' THEN (SELECT COUNT(*)::int FROM share_link_items i WHERE i.link_id=p.id)
      WHEN 'paid_batch' THEN (SELECT COUNT(DISTINCT i.file_id)::int FROM paid_batch_items i WHERE i.batch_link_id=p.id) ELSE 1 END AS item_count
  FROM page p ORDER BY p.created_at DESC,p.kind,p.id DESC`,params);
  let counts=null;
  if(page===1&&!q&&tab==='all') {
    counts=rows.length<=limit
      ? {shareLinks:rows.filter(r=>r.kind==='share').length,paidLinks:rows.filter(r=>r.kind!=='share').length}
      : await countCatalogLinks(pool,ownerId);
  }
  return {rows:rows.slice(0,limit),pagination:{page,limit,hasMore:rows.length>limit},counts};
}
