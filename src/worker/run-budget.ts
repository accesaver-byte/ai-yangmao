// Compare the stored date prefix, not a UTC conversion of each record. Bare dates,
// spaces, T, fractional seconds and timezone offsets all stay in the original day.
const day=(key:string)=>`started_at>=${key} AND started_at<date(${key},'+1 day')`;
const month=(key:string)=>`started_at>=${key} AND started_at<strftime('%Y-%m',${key}||'-01','+1 month')`;
const extraction="(json_extract(stats,'$.line') IS NULL OR json_extract(stats,'$.line')='extraction')";

export const expireReservations=`UPDATE runs INDEXED BY runs_model_reserved
 SET tokens=0,cost_cny=0,stats=json_set(stats,'$.state','expired')
 WHERE kind='model' AND json_extract(stats,'$.state')='reserved' AND started_at<?`;

// Keep the original rowid summation order for money even when calls settle out of order.
// All enabled quotas are checked inside the INSERT, including the three shared pool limits.
export const reserveBudget=`INSERT INTO runs (kind,started_at,finished_at,ok,stats,tokens,cost_cny)
 SELECT 'model', ?1, ?1, 0, ?2, ?3, ?4
 WHERE (?6=0 OR (SELECT coalesce(sum(tokens),0) FROM runs WHERE ${day('?5')})+?3<=?6)
 AND (?4=0 OR (SELECT coalesce(sum(cost_cny ORDER BY id),0) FROM runs WHERE ${month('?7')} AND (
   (?9='screening' AND json_extract(stats,'$.line')='screening') OR (?9<>'screening' AND ${extraction})
 ))+?4<=?8)
 AND (?9<>'screening' OR ?4=0 OR (SELECT coalesce(sum(cost_cny ORDER BY id),0) FROM runs
   WHERE ${day('?5')} AND json_extract(stats,'$.line')='screening')+?4<=?15)
 AND (?10 IS NULL OR (SELECT count(*)+1<=?11
   AND (?12='urgent' OR count(*) FILTER (WHERE json_extract(stats,'$.purpose') IN ('normal','backfill'))+1<=?13)
   AND (?12<>'backfill' OR count(*) FILTER (WHERE json_extract(stats,'$.purpose')='backfill')+1<=?14)
   FROM runs WHERE ${day('?5')} AND json_extract(stats,'$.pool')='openrouter-free'))
 RETURNING id`;

export const readBudget=`SELECT
 coalesce(sum(tokens) FILTER (WHERE ${day('?1')}),0) AS tokens_today,
 coalesce(sum(cost_cny ORDER BY id) FILTER (WHERE ${extraction}),0) AS cost_month
 FROM runs WHERE ${month('?2')}`;
