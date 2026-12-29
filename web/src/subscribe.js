/* Subscription preferences are local. Management capabilities and webhook URLs never enter local storage. */
async function pSubscribe() {
  const store = 'ym-followed-vendors',
    site = 'https://ai-yangmao.com';
  const hash = location.hash;
  const token = /^#subscribe=([a-f0-9]{32})$/.exec(hash)?.[1];
  const follow = hash.startsWith('#subscribe-vendor-') ? decodeURIComponent(hash.slice(18)) : null;
  const counts = new Map();
  for (const o of OFFERS) if (claimable(o)) counts.set(o.p, (counts.get(o.p) || 0) + 1);
  const vendors = PLATFORMS.slice().sort(
    (a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || a.name.localeCompare(b.name, 'zh'),
  );
  const valid = new Set(vendors.map((p) => p.id));
  let selection = [];
  try {
    selection = JSON.parse(localStorage.getItem(store) || '[]');
  } catch {}
  const chosen = new Set(Array.isArray(selection) ? selection.filter((id) => valid.has(id)) : []);
  if (follow && valid.has(follow)) {
    chosen.add(follow);
    window.history?.replaceState(null, '', '#subscribe');
  }
  const addr = (id, label) =>
    `<div class="row" style="flex-wrap:wrap;margin-top:10px"><input style="flex:1;min-width:10em" readonly id="${id}" aria-label="${label}"><button type="button" class="btn sm" data-sub-copy="${id}">复制</button></div>`;
  main().innerHTML =
    ribbon() +
    ph('订阅提醒', '选择关注的厂商，随时调整。无需注册。') +
    `
 <div id="subscribePanel" style="display:grid;gap:16px;min-width:0;grid-template-columns:minmax(0,1fr)">
 <section class="card"><div class="row" style="justify-content:space-between"><h2>关注厂商</h2><button type="button" class="btn sm" data-all-vendors>全部厂商</button></div>
 <div id="followed" class="chips" aria-live="polite" style="margin-bottom:12px"></div>
 <input type="search" id="vendorSearch" aria-label="搜索厂商" placeholder="搜索厂商">
 <div class="chips" id="vendorChoices" style="margin-top:12px;max-height:210px;overflow:auto;padding:4px"></div></section>
 <section id="botSubscription" class="card" hidden></section>
 <section class="card"><h2>日历</h2><p class="sub">在截止前一天提醒，重置按发生日显示。</p>
 ${addr('calendarUrl', '日历地址')}<a class="btn" id="webcal" style="margin-top:12px">添加到日历</a></section>
 <section class="card"><h2>RSS</h2><label><input type="checkbox" id="resetOnly"> 只看额度重置</label>${addr('rssUrl', 'RSS 地址')}</section>
 <p role="status" id="copyStatus"></p></div>`;
  const panel = document.getElementById('subscribePanel'),
    find = (s) => panel.querySelector(s);
  const ids = () => [...chosen].sort();
  function urls() {
    const q = chosen.size ? '?vendors=' + ids().map(encodeURIComponent).join(',') : '';
    find('#calendarUrl').value = site + '/calendar.ics' + q;
    find('#webcal').href = find('#calendarUrl').value.replace(/^https:/, 'webcal:');
    find('#rssUrl').value = site + '/rss.xml' + q + (find('#resetOnly').checked ? (q ? '&' : '?') + 'tag=reset' : '');
  }
  function choices() {
    const query = find('#vendorSearch').value.trim().toLowerCase();
    find('#vendorChoices').innerHTML =
      vendors
        .filter((p) => [p.id, p.name, ...(p.aliases || [])].join(' ').toLowerCase().includes(query))
        .map(
          (p) =>
            `<button type="button" class="btn sm" style="min-height:36px;max-width:100%;white-space:normal" data-vendor="${esc(p.id)}" aria-pressed="${chosen.has(p.id)}">${chosen.has(p.id) ? '✓ ' : ''}${esc(p.name)} · ${counts.get(p.id) || 0}</button>`,
        )
        .join('') || '<span class="muted">没有匹配的厂商</span>';
  }
  function refresh() {
    find('#followed').innerHTML = chosen.size
      ? vendors
          .filter((p) => chosen.has(p.id))
          .map(
            (p) =>
              `<button type="button" class="chip" style="min-height:32px" aria-label="移除 ${esc(p.name)}" data-remove-vendor="${esc(p.id)}">${esc(p.name)} ×</button>`,
          )
          .join('')
      : '<span class="muted">当前关注全部厂商</span>';
    try {
      localStorage.setItem(store, JSON.stringify(ids()));
    } catch {}
    choices();
    urls();
  }
  find('#vendorSearch').addEventListener('input', choices);
  find('#resetOnly').addEventListener('change', urls);
  panel.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.subCopy) {
      const field = document.getElementById(b.dataset.subCopy);
      try {
        await navigator.clipboard.writeText(field.value);
        toast('已复制');
      } catch {
        field.focus();
        field.select();
        find('#copyStatus').textContent = '请复制已选中的地址。';
      }
    } else if (b.hasAttribute('data-all-vendors')) {
      chosen.clear();
      refresh();
    } else if (b.dataset.vendor || b.dataset.removeVendor) {
      const id = b.dataset.vendor || b.dataset.removeVendor;
      if (!chosen.delete(id)) chosen.add(id);
      refresh();
      ([...panel.querySelectorAll('[data-vendor]')].find((el) => el.dataset.vendor === id) || find('#vendorSearch')).focus();
    }
  });
  refresh();
  const bot = find('#botSubscription');
  async function api(method = 'GET', payload) {
    const r = await fetch('/api/subscriptions' + (token ? '/manage' : ''), {
      method,
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) throw Object.assign(new Error(data.error || '请求失败，请重试。'), { status: r.status });
    return data;
  }
  try {
    const saved = await api();
    if (!panel.isConnected) return;
    if (token) {
      chosen.clear();
      for (const id of saved.vendors) if (valid.has(id)) chosen.add(id);
      refresh();
    }
    bot.hidden = false;
    bot.innerHTML = `<h2>群机器人</h2>
   ${
     token
       ? `<p>已绑定 ${esc(saved.provider)} · 尾号 ${esc(saved.suffix)}</p>`
       : `<details><summary>如何获取机器人地址</summary>
    <p>Discord · 频道设置 → 整合 → Webhook，创建并复制网址。</p>
    <p>飞书 / Lark · 群设置 → 群机器人，添加自定义机器人并复制地址。</p>
    <p>企业微信 · 群设置 → 群机器人，添加后复制 Webhook。</p>
    <p>钉钉 · 群设置 → 机器人，添加自定义机器人并复制地址。</p>
    <p>Slack · 在应用中启用 Incoming Webhooks，选择频道并复制地址。</p></details>`
   }
   <form id="subForm" autocomplete="off">
   ${token ? '' : '<p class="sub">钉钉、飞书如需关键词，请设置为“羊毛”。群内所有人都能通过消息页脚管理此订阅。</p><label>机器人地址<input type="password" required autocomplete="off" id="hookAddress" maxlength="512" placeholder="粘贴 Webhook 地址"></label>'}
   <fieldset style="margin:12px 0;display:flex;gap:12px;flex-wrap:wrap;border:0;padding:0"><legend>提醒内容</legend>
   ${[
     ['reset', '额度重置'],
     ['new', '新上架'],
     ['ending', '3 天内截止'],
   ]
     .map(
       ([v, l]) =>
         `<label><input type="checkbox" name="topic" value="${v}" ${!token || saved.topics.includes(v) ? 'checked' : ''}> ${l}</label>`,
     )
     .join('')}</fieldset>
   ${token ? `<label><input type="checkbox" id="pauseSub" ${saved.paused ? 'checked' : ''}> 暂停推送</label>` : ''}
   <div class="row" style="margin-top:12px"><button type="submit" class="btn pri">${token ? '保存修改' : '发送测试并订阅'}</button>
   ${token ? '<button type="button" class="btn" id="deleteSub">删除订阅</button>' : ''}</div></form>
   <div role="status" id="subStatus"></div>`;
    const form = find('#subForm'),
      status = find('#subStatus');
    const busy = (value) => form.querySelectorAll('button').forEach((b) => (b.disabled = value));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const topics = [...form.querySelectorAll('[name="topic"]')].filter((b) => b.checked).map((b) => b.value);
      if (!topics.length) {
        status.textContent = '至少选一种提醒。';
        return;
      }
      busy(true);
      status.textContent = token ? '正在保存…' : '正在发送测试消息…';
      const payload = { vendors: ids(), topics };
      if (token) payload.paused = find('#pauseSub').checked;
      else {
        payload.address = find('#hookAddress').value.trim();
        find('#hookAddress').value = '';
      }
      try {
        const result = await api(token ? 'PUT' : 'POST', payload);
        if (token) {
          status.textContent = '已保存。';
          return;
        }
        form.remove();
        status.innerHTML = `<p>订阅成功 · 尾号 ${esc(result.suffix)}。请保存管理链接，本页只显示一次。</p>${addr('subLink', '管理链接')}`;
        find('#subLink').value = result.link;
      } catch (err) {
        status.textContent = err.status ? err.message : '网络连接失败，请重试。';
      } finally {
        busy(false);
      }
    });
    find('#deleteSub')?.addEventListener('click', async () => {
      if (!window.confirm('删除后将停止推送，原管理链接也会失效。')) return;
      busy(true);
      try {
        await api('DELETE');
        bot.textContent = '订阅已删除。';
        window.history?.replaceState(null, '', '#subscribe');
      } catch (err) {
        status.textContent = '删除失败，请重试。';
        busy(false);
      }
    });
  } catch (err) {
    if (err.status !== 503 && token) {
      bot.hidden = false;
      bot.textContent = err.status ? err.message : '管理链接暂时无法读取。';
    }
  }
}
