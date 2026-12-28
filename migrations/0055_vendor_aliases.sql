-- 2026-12-28 管理员批准准入。先迁移后灌种子时，也要保留别名。

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('scnet','超算互联网（SCNet）','cloud','approved','https://www.scnet.cn',json_array('SCNet','超算互联网','国家超算互联网'),json_array())
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases;

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('river-ai','River AI','tool','approved','https://river.ai',json_array('River Pilot','River AI'),json_array('@river_ai_inc'))
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases,
  x_handles=CASE WHEN json_array_length(x_handles)=0 THEN excluded.x_handles ELSE x_handles END;

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('ifm-mbzuai','IFM（MBZUAI 基础模型研究院）','lab','approved','https://ifm.ai',json_array('IFM','K2 Horizon','Jais','MBZUAI'),json_array('@IFM_AI'))
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases,
  x_handles=CASE WHEN json_array_length(x_handles)=0 THEN excluded.x_handles ELSE x_handles END;

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('munito','Munito AI','infra','approved','https://munito.ai',json_array('Munito'),json_array('@munitoai'))
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases,
  x_handles=CASE WHEN json_array_length(x_handles)=0 THEN excluded.x_handles ELSE x_handles END;

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('lg-exaone','LG AI Research（EXAONE）','lab','approved','https://docs.exaone.ai',json_array('EXAONE','K-EXAONE','LG AI Research','LG AI 研究院'),json_array())
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases;

INSERT INTO platforms(id,name,type,status,site,aliases,x_handles)
VALUES ('huawei-xiaoyi','华为小艺','tool','approved','https://consumer.huawei.com',json_array('小艺','华为小艺','小艺 Work','Celia'),json_array())
ON CONFLICT(id) DO UPDATE SET aliases=excluded.aliases;
