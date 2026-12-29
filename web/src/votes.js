// Public counts can be cached. The visitor's choice is fetched only on the detail page.
const offerVotes = (() => {
  const counts = new Map(),
    recent = new Map();
  let loading,
    expires = 0;
  function hint(row) {
    if (row?.pending) return '有人反映已失效，正在核对';
    return row?.ok >= 3 ? row.ok + ' 人确认能领' : '';
  }
  function card(o) {
    if (!claimable(o) || META.degraded) return '';
    const text = hint(counts.get(o.id));
    return `<div class="small muted" data-vote-hint="${esc(o.id)}" ${text ? '' : 'hidden'}>${esc(text)}</div>`;
  }
  function paintCards() {
    for (const el of document.querySelectorAll('[data-vote-hint]')) {
      el.textContent = hint(counts.get(el.dataset.voteHint));
      el.hidden = !el.textContent;
    }
  }
  async function refresh() {
    if (loading || META.degraded || expires > Date.now() || !document.querySelector('[data-vote-hint]')) return;
    loading = true;
    try {
      const response = await fetch('/api/votes', { credentials: 'omit' });
      if (!response.ok) return;
      const { votes, readOnly } = await response.json();
      counts.clear();
      for (const [id, row] of Object.entries(votes || {})) counts.set(id, row);
      for (const [id, local] of recent) {
        if (readOnly || local.until <= Date.now()) recent.delete(id);
        else counts.set(id, local.row);
      }
      expires = Date.now() + 60000;
      paintCards();
    } catch {
      /* Voting is optional. Keep the offer list usable offline. */
    } finally {
      loading = false;
    }
  }
  function controls(o) {
    if (!claimable(o) || META.degraded) return '';
    return `<div class="row small" data-vote-box hidden style="margin-bottom:16px">
      <span>这条还能领吗？</span>
      <button type="button" class="btn sm" data-vote="ok" aria-pressed="false">还能领</button>
      <button type="button" class="btn sm" data-vote="bad" aria-pressed="false">已失效</button>
      <span class="muted" role="status"></span></div>`;
  }
  async function setup(o) {
    const box = document.querySelector('[data-vote-box]');
    if (!box) return;
    const path = '/api/offers/' + encodeURIComponent(o.id) + '/vote';
    const status = box.querySelector('[role="status"]');
    let mine,
      busy = false;
    function paint(row) {
      if (!Number.isInteger(row?.ok) || !Number.isInteger(row.bad)) return;
      mine = row.vote;
      counts.set(o.id, row);
      recent.set(o.id, { row, until: Date.now() + 60000 });
      paintCards();
      for (const button of box.querySelectorAll('button')) {
        const key = button.dataset.vote;
        button.setAttribute('aria-pressed', String(mine === key));
        button.textContent = (key === 'ok' ? '还能领 ' : '已失效 ') + row[key];
      }
      const date = new Date(row.checkedAt);
      const two = (n) => String(n).padStart(2, '0');
      status.textContent = row.pending
        ? hint(row)
        : row.checkedAt
          ? `${two(date.getMonth() + 1)} 月 ${two(date.getDate())} 日核对过，仍可领`
          : '';
      box.hidden = false;
    }
    try {
      paint(await commentRequest(path));
    } catch {
      return;
    }
    box.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-vote]');
      if (!button || busy) return;
      busy = true;
      box.setAttribute('aria-busy', 'true');
      try {
        await anonymousCommentSession();
        const vote = button.dataset.vote;
        paint(await commentRequest(path, { vote: vote === mine ? null : vote }));
      } catch (error) {
        if (error.status === 503 || error.status === 404) box.hidden = true;
        else status.textContent = error.status === 429 ? '投票太频繁，请稍后再试' : '未能投票，请刷新后重试';
      } finally {
        busy = false;
        box.removeAttribute('aria-busy');
      }
    });
  }
  return { card, controls, setup, refresh };
})();
