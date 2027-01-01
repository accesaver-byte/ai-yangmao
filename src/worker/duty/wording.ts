import { benefitFacts, stepFactText } from '../../shared/duty';

// Preserve the whole condition, including negations and the specific plan, country or exclusion.
const conditions = [
  /会员|订阅|套餐|付费|收费|付款|支付|购买|消费|充值|续订|续费|续期|扣款|扣费|预付|绑卡|银行卡|信用卡|借记卡|钱包/,
  /新人|新老|新客|老客|新注册|首次|首单|首充|从未|(?:新|老|旧|已有|现有|存量|所有|全部|指定|部分|特定|受邀|符合条件的?)(?:用户|客户|账号|帐号|账户)|人人|面向|适用于|开放给|资格/,
  /学生|在校|教育|校园|教师|企业|公司|商家|团队|组织|实名|身份验证|年龄|年满|邀请|受邀|定向|白名单|入选|选中|获选|灰度|抽签/,
  /手机号|手机验证|电话号码|电话验证|(?:绑定|验证|提供|关联)手机|短信验证|海外号|申请|审核|审批|批准/,
  /地区|区域|国家|国籍|居住|所在地|国际版|境内|境外|海外|国内|大陆|中国|美国|英国|欧盟|日本|香港|台湾|加拿大|德国|法国|印度|韩国|新加坡|澳洲|欧洲|巴西|东南亚|澳门|[美港日]区/,
  /每人|每位|每个?[账帐][号户]|同一|每台|限领|限购|限量|名额|[送领发用抢]完|[送领发售]罄|库存|数量有限|先到先得|商用|商业|个人用途|转让|转赠/,
  /仅|限(?!时|额|速|次)|专属|专享|须|需|要求|强制|方可|才能|才可|不(?!限)|无权|禁止|除外|排除|例外|符合条件|停止|结束|失效|下架|尚未|无法|未开放/,
  /\b(?:members?(?:ship)?|subscri\w+|paid|pay\w*|purchase|billing|cards?|auto[- ]?renew\w*|new|existing|returning|first[- ]time|students?|education|business|enterprise|companies|teams?)\b/i,
  /\b(?:real[- ]name|identity|kyc|invit\w+|selected|eligible|targeted|regions?|countr\w+|residents?|phone|mobile number|apply|application|approv\w*|one per|while supplies last|first come|commercial|personal use)\b/i,
  /\b(?:per (?:user|account|person|device)|only|must|need\w*|requir\w*|except|exclud\w*|cannot|not|no|unavailable)\b/i,
];

// Compare in order, including repetitions. A price, a cap and a monthly grant are different facts.
const anchors = [
  /[+\-~<>≤≥≈]?\d+(?:[.,:]\d+)*\s*(?:[万亿千百]?(?:美元|美金|人民币|元|积分|点数|代币|次|张|条|款|种|份|个|秒|分钟|小时|天|日|周|月|年|岁|折|[a-z]+)|[\p{Script=Han}]{1,3})?/u,
  /[零一二两三四五六七八九十百千万亿]+(?=次|个|张|天|周|月|年|美元|元|积分|小时|分钟)|[$¥€£%]/,
  /(?:每|按|\/\s*)(?:日|天|周|月|年|小时|分钟|次|人|张)|单次|一次性|累计|总计|最[多少高低大]|至多|至少|封顶|上限|下限|不限|无限|限额|限次|限时|限速|配额|有效期|过期|截止|截至|永久|长期/,
  /扣除|消耗|花费|原价|折扣|抵扣|减免|返还|售价|价格|标价|成本|单价|美元|美金|人民币|积分|代币|免费|试用|图片|视频|音频|文本|<模型数>/,
  /\b(?:daily|weekly|monthly|yearly|per|each|once|twice|limited|unlimited|expires?|until|maximum|minimum|up to|costs?|price|quota|limit\w*|usd|cny|credits?|tokens?|dollars?|rpm|tpm)\b/,
  /\b(?:days?|weeks?|months?|years?|minutes?|hours?|requests?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)\b/,
];
const factsPattern = new RegExp(anchors.map((r) => r.source).join('|'), 'giu');

function facts(text: string, skipLabels = false) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const restrictions = normalized
    .split(/[。;!?\n]/u)
    .map((s) => s.trim())
    .filter((s) => {
      const compact = s.replace(/\s+/g, '');
      return conditions.some((pattern) => pattern.test(s) || pattern.test(compact));
    });
  return [
    ...restrictions,
    ...benefitFacts(normalized, []).dates.map((d) => d.key),
    ...Array.from(normalized.matchAll(factsPattern), (m) => m[0].replace(/\s+/g, '')),
    ...(skipLabels ? [] : (normalized.match(/[a-z]+|输入|输出/g) ?? [])),
  ];
}

// An extracted model label must not hide a price or eligibility clause in the edited copy.
export function canMaskModelName(name: string) {
  return /[a-z]/i.test(name) && !/\d\s*\p{Script=Han}/u.test(name) && !facts(name.replace(/\d+/g, ' '), true).length;
}

export function sameWordingFacts(before: string, after: string) {
  return JSON.stringify(facts(before)) === JSON.stringify(facts(after));
}

export function sameStepFacts(before: string[], after: string[]) {
  // Ordinary instructions may be added or removed. Reordering must preserve the facts of each step.
  const compare = (steps: string[]) =>
    steps
      .map((s) => facts(stepFactText(s), true))
      .filter((list) => list.length)
      .map((list) => JSON.stringify(list))
      .sort();
  return JSON.stringify(compare(before)) === JSON.stringify(compare(after));
}
