const state = {
  overview: null,
  templates: [],
  contacts: [],
  segments: [],
  campaigns: [],
  followups: [],
  messages: [],
  webhooks: [],
  settings: {},
  selectedContactIds: new Set(),
};

const TAB_META = {
  overview: ['Analytics & Overview', 'Real-time delivery telemetry, read receipts & campaign performance'],
  campaigns: ['Bulk Campaigns & Queue', 'Launch rate-limited campaigns, schedule blasts & manage active queues'],
  followups: ['Follow-up Automations', 'Automated nudges on unread timeouts & inbound keyword replies'],
  contacts: ['Contacts & Segments', 'CSV / Excel imports, segmentation, tagging & opt-out compliance'],
  templates: ['Templates & Approvals', 'Build Meta Cloud API templates & simulate approval workflows'],
  logs: ['Delivery & Failure Logs', 'Message-level audit trail, Meta error codes & CSV export'],
  api: ['Cloud API & Webhooks', 'Official WhatsApp Graph API v21.0 settings & live webhook stream'],
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = `toast ${isError ? 'error' : ''}`;
  el.textContent = msg;
  document.getElementById('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

window.switchTab = function switchTab(tab) {
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
  const [title, sub] = TAB_META[tab] || ['Panel', ''];
  document.getElementById('pageTitle').textContent = title;
  document.getElementById('pageSubtitle').textContent = sub;
};

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.getElementById('quickNewCampaignBtn').addEventListener('click', () => switchTab('campaigns'));

/* ---------------- OVERVIEW ---------------- */
async function loadOverview() {
  state.overview = await api('/api/overview');
  const { totals, contactStats, templateStats, campaigns, errorBreakdown, settings } = state.overview;
  state.settings = settings;
  updateHeaderBadges(settings);

  const sent = Number(totals.sent || 0);
  const deliv = Number(totals.delivered || 0);
  const read = Number(totals.read || 0);
  const delivRate = sent ? ((deliv / sent) * 100).toFixed(1) : '0.0';
  const readRate = deliv ? ((read / deliv) * 100).toFixed(1) : '0.0';

  document.getElementById('overviewKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Messages Sent</div><div class="kpi-value">${sent}</div><div class="kpi-sub">${totals.queued || 0} currently queued</div></div>
    <div class="kpi-card"><div class="kpi-label">Delivery Rate</div><div class="kpi-value">${delivRate}%</div><div class="kpi-sub">${deliv} delivered / ${totals.failed || 0} failed</div></div>
    <div class="kpi-card"><div class="kpi-label">Read Receipts</div><div class="kpi-value">${readRate}%</div><div class="kpi-sub">${read} read • ${totals.replied || 0} replied</div></div>
    <div class="kpi-card"><div class="kpi-label">Active Audience</div><div class="kpi-value">${contactStats.active_contacts || 0}</div><div class="kpi-sub">${contactStats.opted_out_contacts || 0} opted out suppressed</div></div>
    <div class="kpi-card"><div class="kpi-label">Auto Follow-Ups</div><div class="kpi-value">${totals.followups_sent || 0}</div><div class="kpi-sub">${templateStats.approved_templates || 0}/${templateStats.total_templates || 0} templates approved</div></div>
  `;

  // Funnel
  const maxVal = Math.max(1, Number(totals.total_messages || 1));
  const funnelSteps = [
    ['Total Queued', totals.total_messages || 0, '#64748b'],
    ['Sent', sent, '#0ea5e9'],
    ['Delivered', deliv, '#10b981'],
    ['Read', read, '#3b82f6'],
    ['Replied', totals.replied || 0, '#8b5cf6'],
    ['Failed', totals.failed || 0, '#ef4444'],
  ];
  document.getElementById('funnelContainer').innerHTML = funnelSteps
    .map(([label, val, color]) => {
      const pct = Math.round((Number(val) / maxVal) * 100);
      return `
        <div class="funnel-row">
          <div class="funnel-label">${label}</div>
          <div class="funnel-bar-bg">
            <div class="funnel-bar-fill" style="width:${Math.max(pct, val > 0 ? 6 : 0)}%; background:${color};">${pct}%</div>
          </div>
          <div class="funnel-val">${val}</div>
        </div>
      `;
    })
    .join('');

  // SVG Campaign Bar Chart
  const chartCamps = campaigns.slice(0, 5).reverse();
  if (chartCamps.length === 0) {
    document.getElementById('campaignChartContainer').innerHTML = '<div class="muted text-sm">No campaign data yet.</div>';
  } else {
    const maxBar = Math.max(1, ...chartCamps.map((c) => Number(c.total_recipients || 1)));
    const w = 480;
    const h = 210;
    const groupW = w / chartCamps.length;
    const barsSvg = chartCamps
      .map((c, idx) => {
        const x0 = idx * groupW + 18;
        const sH = Math.round(((c.sent_count || 0) / maxBar) * 140);
        const dH = Math.round(((c.delivered_count || 0) / maxBar) * 140);
        const rH = Math.round(((c.read_count || 0) / maxBar) * 140);
        const label = esc((c.name || '').slice(0, 11));
        return `
          <rect x="${x0}" y="${165 - sH}" width="14" height="${sH}" rx="3" fill="#0ea5e9"></rect>
          <rect x="${x0 + 17}" y="${165 - dH}" width="14" height="${dH}" rx="3" fill="#10b981"></rect>
          <rect x="${x0 + 34}" y="${165 - rH}" width="14" height="${rH}" rx="3" fill="#3b82f6"></rect>
          <text x="${x0 + 24}" y="186" text-anchor="middle" font-size="10" fill="#64748b">${label}</text>
        `;
      })
      .join('');
    document.getElementById('campaignChartContainer').innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" style="width:100%; height:auto;">
        <line x1="10" y1="165" x2="${w - 10}" y2="165" stroke="#e2e8f0" />
        ${barsSvg}
        <g transform="translate(14, 10)" font-size="10.5" fill="#475569">
          <rect width="10" height="10" rx="2" fill="#0ea5e9"/><text x="14" y="9">Sent</text>
          <rect x="55" width="10" height="10" rx="2" fill="#10b981"/><text x="69" y="9">Delivered</text>
          <rect x="132" width="10" height="10" rx="2" fill="#3b82f6"/><text x="146" y="9">Read</text>
        </g>
      </svg>
    `;
  }

  // Recent Campaigns Table
  document.getElementById('overviewCampaignsTable').innerHTML = `
    <thead><tr><th>Campaign</th><th>Status</th><th>Delivered</th><th>Read</th></tr></thead>
    <tbody>
      ${campaigns.slice(0, 5).map((c) => `
        <tr>
          <td><strong>${esc(c.name)}</strong><div class="muted text-sm">${esc(c.template_name)}</div></td>
          <td><span class="badge st-${esc(c.status)}">${esc(c.status)}</span></td>
          <td>${c.delivered_count}/${c.total_recipients}</td>
          <td>${c.read_count}</td>
        </tr>
      `).join('')}
    </tbody>
  `;

  // Error breakdown
  document.getElementById('errorBreakdownContainer').innerHTML = errorBreakdown.length
    ? errorBreakdown.map((e) => `
        <div class="wh-item" style="margin-bottom:8px;">
          <div class="wh-top">
            <span class="badge st-FAILED">Meta Code ${esc(e.error_code)}</span>
            <strong>${e.count} failure(s)</strong>
          </div>
          <div class="text-sm muted">${esc(e.error_message)}</div>
        </div>
      `).join('')
    : '<div class="muted text-sm">No delivery failures recorded yet.</div>';
}

/* ---------------- CAMPAIGNS & BUILDER ---------------- */
async function loadCampaigns() {
  state.campaigns = await api('/api/campaigns');
  document.getElementById('campaignsTable').innerHTML = `
    <thead>
      <tr>
        <th>Campaign</th><th>Target</th><th>Rate</th><th>Progress</th><th>Delivery Stats</th><th>Status</th><th>Controls</th>
      </tr>
    </thead>
    <tbody>
      ${state.campaigns.map((c) => {
        const done = (c.sent_count || 0) + (c.failed_count || 0) + (c.skipped_count || 0);
        const pct = c.total_recipients ? Math.min(100, Math.round((done / c.total_recipients) * 100)) : 0;
        const actions = [];
        if (c.status === 'RUNNING') actions.push(`<button class="btn btn-sm btn-secondary" onclick="campAction(${c.id},'pause')">Pause</button>`);
        if (c.status === 'PAUSED') actions.push(`<button class="btn btn-sm btn-primary" onclick="campAction(${c.id},'resume')">Resume</button>`);
        if (['RUNNING', 'PAUSED', 'SCHEDULED'].includes(c.status)) actions.push(`<button class="btn btn-sm btn-danger" onclick="campAction(${c.id},'cancel')">Cancel</button>`);
        return `
          <tr>
            <td><strong>${esc(c.name)}</strong><div class="muted text-sm">Tpl: ${esc(c.template_name)}${c.followup_name ? ` • Auto: ${esc(c.followup_name)}` : ''}</div></td>
            <td>${c.segment_tag ? `<span class="tag">${esc(c.segment_tag)}</span>` : '<span class="muted">All Opt-In</span>'}</td>
            <td>${c.rate_limit_per_sec}/s</td>
            <td>
              <div class="progress-bg"><div class="progress-fill" style="width:${pct}%"></div></div>
              <div class="text-sm muted">${done}/${c.total_recipients} (${pct}%)</div>
            </td>
            <td class="text-sm">Sent: <strong>${c.sent_count}</strong> • Deliv: <strong>${c.delivered_count}</strong> • Read: <strong>${c.read_count}</strong> • Fail: <strong>${c.failed_count}</strong></td>
            <td><span class="badge st-${esc(c.status)}">${esc(c.status)}</span></td>
            <td>${actions.join(' ') || `<button class="btn btn-sm btn-ghost" onclick="viewCampaignLogs(${c.id})">Logs</button>`}</td>
          </tr>
        `;
      }).join('')}
    </tbody>
  `;

  // Populate log campaign filter
  const logFilter = document.getElementById('logCampaignFilter');
  const cur = logFilter.value;
  logFilter.innerHTML = `<option value="">All Campaigns</option>` +
    state.campaigns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  logFilter.value = cur;
}

window.campAction = async function campAction(id, action) {
  try {
    await api(`/api/campaigns/${id}/action`, { method: 'POST', body: JSON.stringify({ action }) });
    toast(`Campaign ${action}d`);
    loadCampaigns();
    loadOverview();
  } catch (err) {
    toast(err.message, true);
  }
};

window.viewCampaignLogs = function viewCampaignLogs(campId) {
  document.getElementById('logCampaignFilter').value = String(campId);
  switchTab('logs');
  loadMessages();
};

function renderBubbleHtml(tpl, vars = {}) {
  if (!tpl) return '<span class="muted">Select a template...</span>';
  let body = esc(tpl.body || '');
  body = body.replace(/\{\{(\d+)\}\}/g, (_, num) => {
    const mapped = vars[num];
    let sampleVal = mapped;
    if (mapped === 'name') sampleVal = 'Aarav Sharma';
    else if (mapped === 'company') sampleVal = 'FinEdge Labs';
    else if (!mapped) sampleVal = `{{${num}}}`;
    return `<strong style="color:#059669;">${esc(sampleVal)}</strong>`;
  });
  const btns = JSON.parse(tpl.buttons_json || '[]');
  return `
    ${tpl.header_text ? `<div class="wa-header-txt">${esc(tpl.header_text)}</div>` : ''}
    <div class="wa-body-txt">${body}</div>
    ${tpl.footer ? `<div class="wa-footer-txt">${esc(tpl.footer)}</div>` : ''}
    <div class="wa-time">09:30 AM ✓✓</div>
    ${btns.map((b) => `<div class="wa-btn">↪ ${esc(b.text)}</div>`).join('')}
  `;
}

function updateCampaignBuilderPreview() {
  const tplId = Number(document.getElementById('campTemplate').value);
  const tpl = state.templates.find((t) => t.id === tplId);
  const vars = {};
  document.querySelectorAll('#campVarInputs input').forEach((inp) => {
    vars[inp.dataset.var] = inp.value;
  });
  document.getElementById('campLivePreview').innerHTML = renderBubbleHtml(tpl, vars);
}

function renderCampaignVariableInputs() {
  const tplId = Number(document.getElementById('campTemplate').value);
  const tpl = state.templates.find((t) => t.id === tplId);
  const container = document.getElementById('campVarInputs');
  if (!tpl) {
    container.innerHTML = '';
    return;
  }
  const matches = [...new Set([...(tpl.body.matchAll(/\{\{(\d+)\}\}/g))].map((m) => m[1]))];
  container.innerHTML = matches
    .map((num) => `
      <div class="field">
        <label>Variable {{${num}}}</label>
        <input type="text" data-var="${num}" value="${num === '1' ? 'name' : num === '2' ? '25%' : 'Enterprise'}" placeholder="name, company, or text" />
      </div>
    `)
    .join('');
  container.querySelectorAll('input').forEach((i) => i.addEventListener('input', updateCampaignBuilderPreview));
  updateCampaignBuilderPreview();
}

document.getElementById('campTemplate').addEventListener('change', renderCampaignVariableInputs);
document.getElementById('campRateLimit').addEventListener('input', (e) => {
  document.getElementById('rateLimitVal').textContent = e.target.value;
});
document.getElementById('campScheduleMode').addEventListener('change', (e) => {
  document.getElementById('campScheduleTimeWrap').classList.toggle('hidden', e.target.value !== 'later');
});

document.getElementById('campaignForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const varMap = {};
    document.querySelectorAll('#campVarInputs input').forEach((inp) => {
      varMap[inp.dataset.var] = inp.value.trim();
    });
    const schedMode = document.getElementById('campScheduleMode').value;
    const payload = {
      name: document.getElementById('campName').value,
      template_id: Number(document.getElementById('campTemplate').value),
      segment_tag: document.getElementById('campSegment').value,
      variable_map: varMap,
      rate_limit_per_sec: Number(document.getElementById('campRateLimit').value),
      followup_rule_id: document.getElementById('campFollowup').value || null,
      scheduled_at: schedMode === 'later' ? document.getElementById('campScheduledAt').value : null,
    };
    const res = await api('/api/campaigns', { method: 'POST', body: JSON.stringify(payload) });
    toast(`Campaign launched! ${res.summary.queued} queued, ${res.summary.skipped} opted-out skipped.`);
    document.getElementById('campName').value = '';
    await Promise.all([loadCampaigns(), loadOverview(), loadMessages()]);
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------------- TEMPLATES ---------------- */
async function loadTemplates() {
  state.templates = await api('/api/templates');
  document.getElementById('templatesTable').innerHTML = `
    <thead><tr><th>Name</th><th>Category</th><th>Language</th><th>Body</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>
      ${state.templates.map((t) => `
        <tr>
          <td><strong>${esc(t.name)}</strong></td>
          <td><span class="tag">${esc(t.category)}</span></td>
          <td>${esc(t.language)}</td>
          <td style="max-width:340px;"><div class="text-sm">${esc(t.body)}</div>${t.rejection_reason ? `<div class="text-sm" style="color:#b91c1c;">${esc(t.rejection_reason)}</div>` : ''}</td>
          <td><span class="badge st-${esc(t.status)}">${esc(t.status)}</span></td>
          <td>
            ${t.status === 'PENDING' ? `
              <button class="btn btn-sm btn-primary" onclick="simReview(${t.id},'APPROVED')">Approve</button>
              <button class="btn btn-sm btn-danger" onclick="simReview(${t.id},'REJECTED')">Reject</button>
            ` : ''}
            ${t.status === 'REJECTED' ? `<button class="btn btn-sm btn-secondary" onclick="simReview(${t.id},'APPROVED')">Re-Approve</button>` : ''}
          </td>
        </tr>
      `).join('')}
    </tbody>
  `;

  const approved = state.templates.filter((t) => t.status === 'APPROVED');
  const opts = approved.map((t) => `<option value="${t.id}">${esc(t.name)} (${t.category})</option>`).join('');
  document.getElementById('campTemplate').innerHTML = opts;
  document.getElementById('fuTemplate').innerHTML = opts;
  renderCampaignVariableInputs();
}

window.simReview = async function simReview(id, decision) {
  await api(`/api/templates/${id}/simulate-review`, { method: 'POST', body: JSON.stringify({ decision }) });
  toast(`Template marked ${decision}`);
  loadTemplates();
};

function updateTemplateBuilderPreview() {
  const fakeTpl = {
    header_text: document.getElementById('tplHeader').value,
    body: document.getElementById('tplBody').value || 'Start typing your template body...',
    footer: document.getElementById('tplFooter').value,
    buttons_json: JSON.stringify(document.getElementById('tplBtnText').value ? [{ text: document.getElementById('tplBtnText').value }] : []),
  };
  document.getElementById('tplBuilderPreview').innerHTML = renderBubbleHtml(fakeTpl, {});
}
['tplHeader', 'tplBody', 'tplFooter', 'tplBtnText'].forEach((id) => {
  document.getElementById(id).addEventListener('input', updateTemplateBuilderPreview);
});

document.getElementById('templateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const btnTxt = document.getElementById('tplBtnText').value.trim();
    await api('/api/templates', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('tplName').value,
        category: document.getElementById('tplCategory').value,
        language: document.getElementById('tplLang').value,
        header_type: document.getElementById('tplHeader').value ? 'TEXT' : 'NONE',
        header_text: document.getElementById('tplHeader').value,
        body: document.getElementById('tplBody').value,
        footer: document.getElementById('tplFooter').value,
        buttons: btnTxt ? [{ type: 'QUICK_REPLY', text: btnTxt }] : [],
      }),
    });
    toast('Template submitted to Meta (Status: PENDING). Use Approve to simulate review.');
    e.target.reset();
    updateTemplateBuilderPreview();
    loadTemplates();
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------------- CONTACTS & SEGMENTS ---------------- */
async function loadContactsAndSegments() {
  const search = document.getElementById('contactSearch').value;
  const tag = document.getElementById('contactTagFilter').value;
  const opt = document.getElementById('contactOptFilter').value;

  const [contacts, segments] = await Promise.all([
    api(`/api/contacts?search=${encodeURIComponent(search)}&tag=${encodeURIComponent(tag)}&opt=${encodeURIComponent(opt)}`),
    api('/api/segments'),
  ]);
  state.contacts = contacts;
  state.segments = segments;

  // Segments cards + Campaign segment select
  document.getElementById('segmentsList').innerHTML = segments
    .map((s) => `
      <div class="seg-card">
        <div class="seg-title">${esc(s.name)}</div>
        <div class="seg-count">${s.contact_count} contacts</div>
        <div class="text-sm muted">${s.filter_tag ? `Tag: <strong>${esc(s.filter_tag)}</strong>` : 'All active contacts'}</div>
      </div>
    `)
    .join('');

  const campSeg = document.getElementById('campSegment');
  const prevSeg = campSeg.value;
  campSeg.innerHTML = segments
    .map((s) => `<option value="${esc(s.filter_tag)}">${esc(s.name)} (${s.contact_count})</option>`)
    .join('');
  if (prevSeg) campSeg.value = prevSeg;

  // Tag filter dropdown
  const allTags = Array.from(new Set(contacts.flatMap((c) => JSON.parse(c.tags_json || '[]')))).sort();
  const tagSel = document.getElementById('contactTagFilter');
  const curTag = tagSel.value;
  tagSel.innerHTML = `<option value="">All Tags</option>` + allTags.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
  tagSel.value = curTag;

  // Contacts Table
  document.getElementById('contactsTable').innerHTML = `
    <thead><tr><th><input type="checkbox" id="selectAllContacts"/></th><th>Name</th><th>Phone</th><th>Company</th><th>Tags</th><th>Opt-In Status</th><th>Action</th></tr></thead>
    <tbody>
      ${contacts.map((c) => {
        const tags = JSON.parse(c.tags_json || '[]');
        return `
          <tr>
            <td><input type="checkbox" class="ct-chk" value="${c.id}" ${state.selectedContactIds.has(c.id) ? 'checked' : ''}/></td>
            <td><strong>${esc(c.name)}</strong><div class="muted text-sm">${esc(c.email)}</div></td>
            <td><code>${esc(c.phone)}</code></td>
            <td>${esc(c.company)}</td>
            <td>${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</td>
            <td>${c.opted_out ? `<span class="badge st-FAILED">OPTED OUT</span><div class="text-sm muted">${esc(c.opt_out_reason)}</div>` : '<span class="badge st-APPROVED">OPTED IN</span>'}</td>
            <td>
              <button class="btn btn-sm ${c.opted_out ? 'btn-primary' : 'btn-danger'}" onclick="toggleOptOut(${c.id}, ${c.opted_out ? 0 : 1})">
                ${c.opted_out ? 'Re-Opt In' : 'Opt Out'}
              </button>
            </td>
          </tr>
        `;
      }).join('')}
    </tbody>
  `;

  document.querySelectorAll('.ct-chk').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.value);
      if (cb.checked) state.selectedContactIds.add(id);
      else state.selectedContactIds.delete(id);
    });
  });
  const selAll = document.getElementById('selectAllContacts');
  if (selAll) {
    selAll.addEventListener('change', () => {
      document.querySelectorAll('.ct-chk').forEach((cb) => {
        cb.checked = selAll.checked;
        const id = Number(cb.value);
        if (selAll.checked) state.selectedContactIds.add(id);
        else state.selectedContactIds.delete(id);
      });
    });
  }

  // Populate reply simulator phone select
  const simSel = document.getElementById('simReplyPhone');
  simSel.innerHTML = contacts.slice(0, 20).map((c) => `<option value="${esc(c.phone)}">${esc(c.name)} (${esc(c.phone)})</option>`).join('');
}

window.toggleOptOut = async function toggleOptOut(id, optedOut) {
  await api(`/api/contacts/${id}/optout`, { method: 'PATCH', body: JSON.stringify({ opted_out: Boolean(optedOut) }) });
  toast(optedOut ? 'Contact marked as Opted-Out' : 'Contact re-opted in');
  loadContactsAndSegments();
  loadOverview();
};

['contactSearch', 'contactTagFilter', 'contactOptFilter'].forEach((id) => {
  document.getElementById(id).addEventListener('input', loadContactsAndSegments);
});

document.getElementById('bulkTagBtn').addEventListener('click', async () => {
  if (state.selectedContactIds.size === 0) return toast('Select at least one contact first', true);
  const tag = prompt('Enter tag name to apply to selected contacts:');
  if (!tag) return;
  await api('/api/contacts/bulk-tag', {
    method: 'POST',
    body: JSON.stringify({ ids: [...state.selectedContactIds], tag }),
  });
  state.selectedContactIds.clear();
  toast(`Applied tag "${tag}"`);
  loadContactsAndSegments();
});

document.getElementById('addContactForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/contacts', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('ctName').value,
        phone: document.getElementById('ctPhone').value,
        company: document.getElementById('ctCompany').value,
        tags: document.getElementById('ctTags').value,
      }),
    });
    toast('Contact saved');
    e.target.reset();
    loadContactsAndSegments();
    loadOverview();
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById('addSegmentForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/segments', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('segName').value,
        filter_tag: document.getElementById('segTag').value,
      }),
    });
    toast('Segment created');
    e.target.reset();
    loadContactsAndSegments();
  } catch (err) {
    toast(err.message, true);
  }
});

// CSV / XLSX Import
const dropzone = document.getElementById('importDropzone');
const fileInput = document.getElementById('importFileInput');
document.getElementById('browseImportBtn').addEventListener('click', () => fileInput.click());
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer.files[0]) handleImportFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) handleImportFile(e.target.files[0]);
});

function handleImportFile(file) {
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const base64 = reader.result.split(',')[1];
      const res = await api('/api/contacts/import', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          contentBase64: base64,
          defaultTag: document.getElementById('importDefaultTag').value.trim(),
        }),
      });
      document.getElementById('importResult').innerHTML = `
        <div class="badge st-APPROVED">Import Complete: ${res.imported} added, ${res.updated} updated, ${res.invalid} invalid rows skipped</div>
      `;
      toast(`Imported ${res.imported + res.updated} contacts from ${file.name}`);
      loadContactsAndSegments();
      loadOverview();
    } catch (err) {
      toast(err.message, true);
    }
  };
  reader.readAsDataURL(file);
}

/* ---------------- FOLLOW-UPS & REPLY SIMULATOR ---------------- */
async function loadFollowups() {
  state.followups = await api('/api/followups');
  document.getElementById('followupsTable').innerHTML = `
    <thead><tr><th>Rule Name</th><th>Trigger</th><th>Follow-up Template</th><th>Triggered</th><th>Status</th><th>Action</th></tr></thead>
    <tbody>
      ${state.followups.map((f) => `
        <tr>
          <td><strong>${esc(f.name)}</strong></td>
          <td>${f.trigger_type === 'NO_READ' ? `Unread after ${f.delay_seconds}s` : `Reply contains "${esc(f.keyword)}"`}</td>
          <td><code>${esc(f.template_name)}</code></td>
          <td><strong>${f.triggered_count}</strong> sent</td>
          <td><span class="badge ${f.active ? 'st-APPROVED' : 'st-SKIPPED'}">${f.active ? 'ACTIVE' : 'PAUSED'}</span></td>
          <td><button class="btn btn-sm btn-secondary" onclick="toggleFollowup(${f.id})">${f.active ? 'Pause' : 'Enable'}</button></td>
        </tr>
      `).join('')}
    </tbody>
  `;
  const sel = document.getElementById('campFollowup');
  sel.innerHTML = `<option value="">None</option>` + state.followups.filter((f) => f.active).map((f) => `<option value="${f.id}">${esc(f.name)}</option>`).join('');
}

window.toggleFollowup = async function toggleFollowup(id) {
  await api(`/api/followups/${id}/toggle`, { method: 'PATCH' });
  loadFollowups();
};

document.getElementById('fuTriggerType').addEventListener('change', (e) => {
  const isKw = e.target.value === 'KEYWORD_REPLY';
  document.getElementById('fuDelayWrap').classList.toggle('hidden', isKw);
  document.getElementById('fuKeywordWrap').classList.toggle('hidden', !isKw);
});

document.getElementById('followupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/followups', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('fuName').value,
        trigger_type: document.getElementById('fuTriggerType').value,
        delay_seconds: Number(document.getElementById('fuDelay').value),
        keyword: document.getElementById('fuKeyword').value,
        followup_template_id: Number(document.getElementById('fuTemplate').value),
      }),
    });
    toast('Follow-up rule saved');
    e.target.reset();
    loadFollowups();
  } catch (err) {
    toast(err.message, true);
  }
});

window.setSimText = function setSimText(txt) {
  document.getElementById('simReplyText').value = txt;
};

document.getElementById('simReplyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const phone = document.getElementById('simReplyPhone').value;
    const text = document.getElementById('simReplyText').value;
    await api('/api/webhooks/simulate-reply', { method: 'POST', body: JSON.stringify({ phone, text }) });
    toast(`Simulated incoming reply "${text}" from ${phone}`);
    await Promise.all([loadMessages(), loadContactsAndSegments(), loadWebhooks(), loadFollowups(), loadOverview()]);
  } catch (err) {
    toast(err.message, true);
  }
});

/* ---------------- LOGS & JSON INSPECTOR ---------------- */
async function loadMessages() {
  const campaignId = document.getElementById('logCampaignFilter').value;
  const status = document.getElementById('logStatusFilter').value;
  const search = document.getElementById('logSearch').value;
  state.messages = await api(`/api/messages?campaign_id=${campaignId}&status=${status}&search=${encodeURIComponent(search)}`);
  document.getElementById('logsTable').innerHTML = `
    <thead><tr><th>Recipient</th><th>Campaign</th><th>WAMID</th><th>Status</th><th>Error / Reply</th><th>Payload</th></tr></thead>
    <tbody>
      ${state.messages.map((m) => `
        <tr>
          <td><strong>${esc(m.contact_name)}</strong><div class="text-sm muted">${esc(m.phone)}</div></td>
          <td>${esc(m.campaign_name)}${m.is_followup ? ' <span class="badge badge-info">Follow-up</span>' : ''}</td>
          <td><code class="text-sm">${esc((m.wamid || '-').slice(0, 22))}${m.wamid && m.wamid.length > 22 ? '…' : ''}</code></td>
          <td><span class="badge st-${esc(m.status)}">${esc(m.status)}</span></td>
          <td class="text-sm">
            ${m.error_code ? `<strong style="color:#b91c1c;">${esc(m.error_code)}</strong>: ${esc(m.error_message)}` : ''}
            ${m.reply_text ? `Reply: "<em>${esc(m.reply_text)}</em>"` : ''}
          </td>
          <td><button class="btn btn-sm btn-ghost" onclick="inspectMessage(${m.id})">Inspect JSON</button></td>
        </tr>
      `).join('')}
    </tbody>
  `;
}

['logSearch', 'logCampaignFilter', 'logStatusFilter'].forEach((id) => {
  document.getElementById(id).addEventListener('input', loadMessages);
});

window.inspectMessage = function inspectMessage(id) {
  const m = state.messages.find((x) => x.id === id);
  if (!m) return;
  document.getElementById('jsonModalTitle').textContent = `${m.contact_name} (${m.phone}) — ${m.status}`;
  try { document.getElementById('modalReqJson').textContent = JSON.stringify(JSON.parse(m.request_payload || '{}'), null, 2); }
  catch { document.getElementById('modalReqJson').textContent = m.request_payload || '{}'; }
  try { document.getElementById('modalResJson').textContent = JSON.stringify(JSON.parse(m.response_payload || '{}'), null, 2); }
  catch { document.getElementById('modalResJson').textContent = m.response_payload || '{}'; }
  document.getElementById('jsonModal').classList.remove('hidden');
};
window.closeModal = function closeModal() {
  document.getElementById('jsonModal').classList.add('hidden');
};

/* ---------------- SETTINGS & WEBHOOKS ---------------- */
function updateHeaderBadges(s) {
  const isLive = s.mode === 'live';
  const badge = document.getElementById('modeBadge');
  badge.textContent = isLive ? 'LIVE CLOUD API' : 'SIMULATOR MODE';
  badge.classList.toggle('live', isLive);
  document.getElementById('sidebarBusinessName').textContent = s.business_name || 'PulseWA Cloud SaaS';
  document.getElementById('previewBizName').textContent = s.business_name || 'PulseWA Cloud SaaS';
  document.getElementById('sidebarModeLabel').textContent = `${isLive ? 'Live Graph API' : 'Simulator Mode'} • ${s.api_version || 'v21.0'}`;
}

async function loadSettings() {
  const s = await api('/api/settings');
  state.settings = s;
  document.getElementById('setMode').value = s.mode || 'simulator';
  document.getElementById('setApiVersion').value = s.api_version || 'v21.0';
  document.getElementById('setWabaId').value = s.waba_id || '';
  document.getElementById('setPhoneId').value = s.phone_number_id || '';
  document.getElementById('setToken').value = s.access_token || '';
  document.getElementById('setVerifyToken').value = s.verify_token || '';
  document.getElementById('setBizName').value = s.business_name || '';
  document.getElementById('setSimFailRate').value = s.sim_failure_rate || '6';
  document.getElementById('webhookUrlDisplay').value = `${location.origin}/api/webhooks/whatsapp`;
  updateHeaderBadges(s);
}

document.getElementById('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const updated = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        mode: document.getElementById('setMode').value,
        api_version: document.getElementById('setApiVersion').value,
        waba_id: document.getElementById('setWabaId').value,
        phone_number_id: document.getElementById('setPhoneId').value,
        access_token: document.getElementById('setToken').value,
        verify_token: document.getElementById('setVerifyToken').value,
        business_name: document.getElementById('setBizName').value,
        sim_failure_rate: document.getElementById('setSimFailRate').value,
      }),
    });
    updateHeaderBadges(updated);
    toast('Cloud API configuration saved');
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById('testApiBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/settings/test', { method: 'POST' });
    document.getElementById('apiTestResult').innerHTML = `<pre class="code-block">${esc(JSON.stringify(res, null, 2))}</pre>`;
    toast('Cloud API connection verified!');
  } catch (err) {
    document.getElementById('apiTestResult').innerHTML = `<div class="badge st-FAILED">${esc(err.message)}</div>`;
    toast(err.message, true);
  }
});

async function loadWebhooks() {
  state.webhooks = await api('/api/webhooks/events');
  document.getElementById('webhookFeed').innerHTML = state.webhooks
    .map((w) => `
      <div class="wh-item">
        <div class="wh-top">
          <div><span class="badge badge-info">${esc(w.event_type)}</span> <span class="badge st-${esc(String(w.status).toUpperCase())}">${esc(w.status)}</span></div>
          <span class="muted text-sm">${esc(w.phone)} • ${new Date(w.created_at).toLocaleTimeString()}</span>
        </div>
        <pre class="code-block" style="max-height:110px;">${esc(w.payload_json)}</pre>
      </div>
    `)
    .join('');
}

/* ---------------- LIVE SSE UPDATES ---------------- */
let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await Promise.all([loadOverview(), loadCampaigns(), loadMessages(), loadWebhooks(), loadFollowups()]);
  }, 450);
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('connected', () => {
    document.getElementById('sseStatus').textContent = '● Live Stream Connected';
  });
  es.addEventListener('campaign_update', scheduleRefresh);
  es.addEventListener('webhook', scheduleRefresh);
  es.addEventListener('followup_triggered', (e) => {
    const d = JSON.parse(e.data);
    toast(`⚡ Auto Follow-up "${d.ruleName}" sent to ${d.contactName}`);
    scheduleRefresh();
  });
  es.addEventListener('contact_optout', (e) => {
    const d = JSON.parse(e.data);
    toast(`🛑 ${d.phone} auto opted-out (${d.reason})`);
    loadContactsAndSegments();
  });
  es.onerror = () => {
    document.getElementById('sseStatus').textContent = '○ Reconnecting...';
  };
}

async function init() {
  await loadTemplates();
  await Promise.all([loadOverview(), loadCampaigns(), loadContactsAndSegments(), loadFollowups(), loadMessages(), loadSettings(), loadWebhooks()]);
  connectSSE();
}
init();
