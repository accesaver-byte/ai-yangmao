-- D1 has no SHA-256 SQL function. Map only exact known hashTerms values and
-- editManagedOffer display-salted variants, computed before/after changing the ID.
-- Original extraction/assertion keys, observation provenance and receipts stay immutable.
CREATE TABLE huawei_hash_0056 (old TEXT PRIMARY KEY, replacement TEXT NOT NULL);
INSERT INTO huawei_hash_0056 VALUES
 ('14651016c46aed2a0948412cbc936d678ea25d53db19340a5c1bb1872756212a','2e30136431c089bfb605f6504ce0bfdac390ce9bcd3d689a8cc1ad5a012406be'),
 ('7eddaed9a78e9474576d817ddcdc5862fee5c2d86cbae195f6abb10242865a81','87c6f5051abce389f6b4b599711a069221dc84c8524949bb4628d718ff9a45f8'),
 -- validateStoredOffer converts NULL source_id to an explicit undefined key.
 -- stableJson includes it in the edit hash although JSON.stringify omits it.
 ('64c923a5cda1f13e5b1bada9f45a60350bbbb34253f6ff005007639762dd8467','7dc267afa6bbbb564d6fd0560e75c84dec0e837fc5035a1d820e2a46065ba8cb');

-- Fail before changing business rows. A missing mapping violates NOT NULL
-- and rolls back the enclosing migration transaction, including this table.
INSERT OR ROLLBACK INTO huawei_hash_0056(old,replacement)
SELECT 'unmapped Huawei fingerprint',NULL WHERE EXISTS (
 SELECT 1 FROM benefit_versions WHERE json_extract(facts_json,'$.issuerProductId.value')='huawei-xiaoyi'
 AND terms_hash NOT IN (SELECT old FROM huawei_hash_0056)
 UNION ALL
 SELECT 1 FROM intake_candidates WHERE json_extract(facts_json,'$.issuerProductId.value')='huawei-xiaoyi'
 AND facts_hash NOT IN (SELECT old FROM huawei_hash_0056)
);

-- 0055 creates Xiaoyi even before the first seed. Use seed defaults on a fresh DB.
INSERT INTO platforms(id,name,type,site,x_handles,aliases)
VALUES ('huaweicloud','HUAWEI 华为','cloud','https://www.huaweicloud.com',json_array('@HuaweiCloud1'),
 json_array('华为','HUAWEI','华为云','Huawei Cloud','ModelArts','码道','CodeArts','果办','OfficeAce','小艺','华为小艺','小艺 Work','Celia'))
ON CONFLICT(id) DO UPDATE SET name=excluded.name, aliases=excluded.aliases
WHERE platforms.name<>excluded.name OR platforms.aliases IS NOT excluded.aliases;

UPDATE offers SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE sources SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE benefit_entities SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE fast_track_jobs SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE identity_search SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE screening_items SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';
UPDATE screening_rules SET scope_value='huaweicloud' WHERE scope_kind='platform' AND scope_value='huawei-xiaoyi';
UPDATE platform_profile_events SET platform_id='huaweicloud' WHERE platform_id='huawei-xiaoyi';

-- Merge both profiles if present, keeping the surviving platform's rates on overlap.
INSERT INTO platform_profiles(platform_id,profile_json,revision,updated_at,updated_by)
SELECT 'huaweicloud',json_set(profile_json,'$.platformId','huaweicloud'),revision,updated_at,updated_by
FROM platform_profiles WHERE platform_id='huawei-xiaoyi'
ON CONFLICT(platform_id) DO UPDATE SET
 revision=max(revision,excluded.revision)+1,
 profile_json=json_set(profile_json,
  '$.revision',max(revision,excluded.revision)+1,
  '$.channels',json((SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(platform_profiles.profile_json,'$.channels') UNION SELECT value FROM json_each(excluded.profile_json,'$.channels')))),
  '$.patterns',json((SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(platform_profiles.profile_json,'$.patterns') UNION SELECT value FROM json_each(excluded.profile_json,'$.patterns')))),
  '$.pitfalls',json((SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(platform_profiles.profile_json,'$.pitfalls') UNION SELECT value FROM json_each(excluded.profile_json,'$.pitfalls')))),
  '$.cadence',json((SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(platform_profiles.profile_json,'$.cadence') UNION SELECT value FROM json_each(excluded.profile_json,'$.cadence')))),
  '$.fieldEditRates',json_patch(excluded.profile_json->'$.fieldEditRates',profile_json->'$.fieldEditRates'),
  '$.quicklyExhausted',json(CASE WHEN profile_json->>'$.quicklyExhausted' OR excluded.profile_json->>'$.quicklyExhausted' THEN 'true' ELSE 'false' END));
DELETE FROM platform_profiles WHERE platform_id='huawei-xiaoyi';

UPDATE identity_aliases SET scope_key='huaweicloud' WHERE scope_key='huawei-xiaoyi';
INSERT INTO identity_blocks(block_key,revision)
SELECT 'huaweicloud'||substr(block_key,length('huawei-xiaoyi')+1),revision
FROM identity_blocks WHERE block_key GLOB 'huawei-xiaoyi:*'
ON CONFLICT(block_key) DO UPDATE SET revision=max(revision,excluded.revision);
DELETE FROM identity_blocks WHERE block_key GLOB 'huawei-xiaoyi:*';

UPDATE identity_refusal_applications SET facts_hash=(SELECT replacement FROM huawei_hash_0056 WHERE old=facts_hash)
 WHERE facts_hash IN (SELECT old FROM huawei_hash_0056);
UPDATE identity_version_routes SET terms_hash=(SELECT replacement FROM huawei_hash_0056 WHERE old=terms_hash)
 WHERE terms_hash IN (SELECT old FROM huawei_hash_0056);
UPDATE benefit_versions SET facts_json=json_set(facts_json,'$.issuerProductId.value','huaweicloud'),
 terms_hash=(SELECT replacement FROM huawei_hash_0056 WHERE old=terms_hash)
 WHERE json_extract(facts_json,'$.issuerProductId.value')='huawei-xiaoyi';
UPDATE intake_candidates SET facts_json=json_set(facts_json,'$.issuerProductId.value','huaweicloud'),
 facts_hash=(SELECT replacement FROM huawei_hash_0056 WHERE old=facts_hash),
 claim_identity_key=CASE WHEN json_extract(claim_identity_key,'$[0]')='huawei-xiaoyi' THEN json_set(claim_identity_key,'$[0]','huaweicloud') ELSE claim_identity_key END
 WHERE json_extract(facts_json,'$.issuerProductId.value')='huawei-xiaoyi';
DROP TABLE huawei_hash_0056;

UPDATE benefit_versions SET display_candidate_json=json_set(display_candidate_json,'$.platformId','huaweicloud')
 WHERE json_extract(display_candidate_json,'$.platformId')='huawei-xiaoyi';
UPDATE intake_candidates SET raw_candidate_json=json_set(raw_candidate_json,'$.candidate.platformId','huaweicloud')
 WHERE json_extract(raw_candidate_json,'$.candidate.platformId')='huawei-xiaoyi';
UPDATE intake_candidates SET raw_candidate_json=json_set(raw_candidate_json,'$.platformId','huaweicloud')
 WHERE json_extract(raw_candidate_json,'$.platformId')='huawei-xiaoyi';
UPDATE offer_proposals SET candidate=json_set(candidate,'$.platformId','huaweicloud')
 WHERE json_extract(candidate,'$.platformId')='huawei-xiaoyi';

-- Membership product/plan IDs are independent. Move only vendor associations.
WITH entries AS (
 SELECT 'products' kind,key,value FROM membership_catalog,json_each(data_json,'$.products')
 UNION ALL SELECT 'plans',key,value FROM membership_catalog,json_each(data_json,'$.plans')
), moved AS (
 SELECT kind,key,CASE WHEN EXISTS(SELECT 1 FROM json_each(e.value,'$.platformIds') WHERE value='huawei-xiaoyi')
  THEN json_set(e.value,'$.platformIds',json((SELECT json_group_array(DISTINCT CASE value WHEN 'huawei-xiaoyi' THEN 'huaweicloud' ELSE value END)
    FROM json_each(e.value,'$.platformIds')))) ELSE e.value END entry
 FROM entries e ORDER BY kind,key
)
UPDATE membership_catalog SET revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
 data_json=json_set(data_json,
  '$.products',json((SELECT json_group_array(json(entry)) FROM moved WHERE kind='products')),
  '$.plans',json((SELECT json_group_array(json(entry)) FROM moved WHERE kind='plans')))
WHERE EXISTS(SELECT 1 FROM entries e,json_each(e.value,'$.platformIds') p WHERE p.value='huawei-xiaoyi');

DELETE FROM platforms WHERE id='huawei-xiaoyi';
