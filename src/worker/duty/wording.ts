import { benefitFacts, stepFactText, type DutyTerms } from '../../shared/duty';

// Keep units, scope and negation with their clause.
function clauses(text: string) {
  let body = text.normalize('NFKC').toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\*\*/g, '');
  for (const d of benefitFacts(body, []).dates) body = body.replace(d.raw, d.key);
  return body.split(/[。;!?\n(),]|\.(?=\s|$)/u).map(s => s.trim()
    .replace(/^students? only$/, '仅限学生')
    .replace(/^up to (\d+) requests? per (day|month)$/, (_, n, period) => (period === 'day' ? '每日' : '每月') + '最多' + n + '次')
    .replace(/^(?:new users (?:get|receive) (?:a )?)?(\d+)[- ]weeks? free trial$/, (s, n) => (s.startsWith('new') ? '新用户' : '') + n + '周免费试用')
    .replace(/credits? expire (?:on )?/g, '积分有效至')
    .replace(/per month|monthly/g, '每月').replace(/per day|daily|每天/g, '每日')
    .replace(/\s+/g, '').replace(/无需|不需要|不用/g, '无需').replace(/必须|需要/g, '须')
    .replace(/(?:即可|可)?(?:领取|获赠|获得|赠送|可领)/g, '领')
    .replace(/^(?:另享|另外|此外|另可)/, '').replace(/^(?:点击|选择)领/, '领')
    .replace(/注册领(?=[a-z]+赠额)/, '注册').replace(/保持(?=无限|免费)/g, '').replace(/[、]+$/g, '')).filter(Boolean);
}

// Only routine navigation can be omitted from the comparison.
const action = /^(?:(?:也可|或|请)?(?:打开|进入|点击|选择|登录|输入|前往|访问|扫码|扫描|查看|按提示|领$)|在[^,]{1,10}点击|通过[^,]{1,10}链接进入)/;
const protectedText = /\d|[%$¥€£]|限|每|次|天|月|年|积分|额度|元|付|费|卡|手机(?!版)|电话|验证(?!码)|学校|邮箱|身份|认证|授权|绑定|申请|审核|审批|会员|订阅|续|充值|公司|实名|商[业用]|邀请|个人|名额|先到|用完|学生|企业|地区|国家|模型|资格|须|需|仅|只|不|无|除|禁|应|才能|方可|only|require|must|paid|member|limit|model/i;
const money = /[$¥€£]\d|\d(?:万|亿|k|m)?(?:美元|元|积分|代币|credits?|tokens?|usd|cny|次)/;
const dateEnd = /(?:本次|活动|整个|优惠|注册|兑换|领).*(?:至|截止|截至|到期|结束|期限)|前(?:领|兑换|注册)|deadline|offerends/;
const detail = /加赠|额外|另赠|个人|积分有效|到账|发放|上线|开放时间|开始时间/;

function conflicts(old: string[], added: string[]) {
  const amounts = new Map<string, Set<string>>(), all = [...old, ...added];
  for (const s of all) {
    const text = s.replace(/\$([\d.]+)/g, '$1美元').replace(/usd/g, '美元').replace(/credits?/g,'积分');
    for (const [, n, unit] of text.matchAll(/(\d+(?:\.\d+)?[万亿km]?)(美元|元|积分|次|token|小时|分钟|天|个月|%)/g)) {
      const values = amounts.get(unit) ?? new Set<string>();
      if (added.includes(s) && values.size && !values.has(n)) return true;
      values.add(n);
      amounts.set(unit,values);
    }
  }
  const opposite = [
    [/无需(?:绑定)?(?:信用)?卡|无需绑卡|nocard/, /(?:须|(?<!无)需|要求)(?:绑定|绑)?(?:信用)?卡|cardrequired/],
    [/(?:^|[^不])可商用|允许商用/, /不可商用|禁止商用|非商业/],
    [/不限量|无限次/, /最多|上限|限额/],
    [/每日|按日|按天|\/日/, /每月|按月|\/月/],
    [/仅限新用户|只限新用户/, /老用户可|所有用户/],
  ];
  const has = (list: string[], re: RegExp) => list.some(s => re.test(s));
  return opposite.some(([a,b]) => (has(added,a) && has(all,b)) || (has(added,b) && has(old,a)));
}

export function onlyAdditions(old: DutyTerms, fields: Record<string, unknown>, quotes: string[], copy: (s: string, next: boolean) => string) {
  function parts(c: DutyTerms) {
    const field = (key: 'title' | 'valueText') => clauses(key in fields ? copy(c[key], c !== old) : c[key]);
    const visible = [...field('title'), ...field('valueText')];
    const validity = clauses(c.creditValidity ?? '');
    const steps = c.steps.flatMap(s => clauses(stepFactText(s)));
    const all = [...visible, ...validity, ...steps].filter(s => !action.test(s) || protectedText.test(s));
    return { visible, validity, all };
  }
  const prior = parts(old), next = parts({ ...old, ...fields });
  if (prior.all.some(s => !next.all.includes(s)) || prior.visible.some(s => money.test(s) && !next.visible.includes(s))) return false;
  const added = next.all.filter(s => !prior.all.includes(s)), proof = new Set(quotes.flatMap(clauses));
  for (const q of proof) {
    const scope = q.match(/^(?:新用户|老用户|学生|会员|订阅用户)/)?.[0];
    if (scope && prior.all.some(s => s.includes(scope) && !/非|不|除|未/.test(s))) proof.add(q.slice(scope.length));
  }
  for (const s of added) {
    if (!proof.has(s)) return false;
    const dates = benefitFacts(s, []).dates, personal = next.validity.includes(s) || detail.test(s);
    if (dates.some(d=>d.key !== (fields.claimEnd ?? old.claimEnd)) && (dateEnd.test(s) || !personal)) return false;
  }
  return !conflicts(prior.all, added);
}
