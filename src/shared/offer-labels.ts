const REQ: Record<string, string> = {
  none: '零门槛', unknown: '条件官方未写明', phone: '需海外手机号', card: '需海外信用卡 / PayPal', net: '需海外网络',
  realname: '需实名认证', biz: '需企业认证', student: '需学生认证', invite: '需邀请码', targeted: '定向发放（仅部分账号）',
};
export const reqText = (r: string) => (r.startsWith('pay:') ? `需充值（${r.slice(4)}）` : r.startsWith('member:') ? `需会员（${r.slice(7)}）` : REQ[r] ?? r);
export const AUD: Record<string, string> = { new: '新用户', old: '老用户', all: '所有用户', unclear: '官方未写明适用对象' };
export const CLAIM: Record<string, string> = { auto: '自动到账，无需操作', signup: '注册即送', app: '下载应用并登录（App / 桌面端 / 命令行工具）', form: '邮件或表单申请', topup: '充值后赠送', member: '会员自动生效', code: '兑换码 / 邀请链接' };
export const TYPE_L: Record<string, string> = { new: '注册新人礼', trial: '应用尝鲜', free: '限时免费开放', perk: '会员福利', topup: '充值赠送', gift: '会员免费送', standing: '常驻免费额度', apply: '申请制' };
