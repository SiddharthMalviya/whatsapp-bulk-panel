import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, seedIfEmpty, getSettingsMap } from './db.js';
import { parseCSV, parseXLSX, normalizePhone } from './parsers.js';
import {
  addSseClient,
  broadcastEvent,
  enqueueCampaignMessages,
  processWebhookPayload,
  recomputeCampaignCounts,
  startQueueWorker,
} from './queue.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

seedIfEmpty();
startQueueWorker();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req, limitBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method || 'GET';

  try {
    // 1. Server-Sent Events stream
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      addSseClient(res);
      return;
    }

    // 2. Overview & Analytics
    if (method === 'GET' && pathname === '/api/overview') {
      const totals = db.prepare(`
        SELECT
          COUNT(*) as total_messages,
          SUM(CASE WHEN status IN ('SENT','DELIVERED','READ','REPLIED') THEN 1 ELSE 0 END) as sent,
          SUM(CASE WHEN status IN ('DELIVERED','READ','REPLIED') THEN 1 ELSE 0 END) as delivered,
          SUM(CASE WHEN status IN ('READ','REPLIED') THEN 1 ELSE 0 END) as read,
          SUM(CASE WHEN status = 'REPLIED' THEN 1 ELSE 0 END) as replied,
          SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed,
          SUM(CASE WHEN status = 'SKIPPED' THEN 1 ELSE 0 END) as skipped,
          SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) as queued,
          SUM(CASE WHEN is_followup = 1 THEN 1 ELSE 0 END) as followups_sent
        FROM campaign_messages
      `).get();

      const contactStats = db.prepare(`
        SELECT
          COUNT(*) as total_contacts,
          SUM(CASE WHEN opted_out = 0 THEN 1 ELSE 0 END) as active_contacts,
          SUM(CASE WHEN opted_out = 1 THEN 1 ELSE 0 END) as opted_out_contacts
        FROM contacts
      `).get();

      const templateStats = db.prepare(`
        SELECT
          COUNT(*) as total_templates,
          SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) as approved_templates
        FROM templates
      `).get();

      const campaigns = db.prepare(`
        SELECT c.*, t.name as template_name
        FROM campaigns c
        JOIN templates t ON t.id = c.template_id
        ORDER BY c.id DESC
        LIMIT 8
      `).all();

      const errorBreakdown = db.prepare(`
        SELECT error_code, error_message, COUNT(*) as count
        FROM campaign_messages
        WHERE status = 'FAILED' AND error_code != ''
        GROUP BY error_code, error_message
        ORDER BY count DESC
      `).all();

      return sendJson(res, 200, {
        totals,
        contactStats,
        templateStats,
        campaigns,
        errorBreakdown,
        settings: getSettingsMap(),
      });
    }

    // 3. Settings & Cloud API Test
    if (method === 'GET' && pathname === '/api/settings') {
      return sendJson(res, 200, getSettingsMap());
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJson(req);
      const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      for (const [k, v] of Object.entries(body)) {
        upsert.run(k, String(v ?? ''));
      }
      const updated = getSettingsMap();
      broadcastEvent('settings_updated', updated);
      return sendJson(res, 200, updated);
    }

    if (method === 'POST' && pathname === '/api/settings/test') {
      const settings = getSettingsMap();
      if (settings.mode === 'live' && settings.access_token && !settings.access_token.includes('demo_token')) {
        try {
          const url = `https://graph.facebook.com/${settings.api_version || 'v21.0'}/${settings.phone_number_id}?fields=display_phone_number,verified_name,quality_rating`;
          const resp = await fetch(url, { headers: { Authorization: `Bearer ${settings.access_token}` } });
          const data = await resp.json();
          if (resp.ok) {
            return sendJson(res, 200, { ok: true, mode: 'live', details: data });
          }
          return sendJson(res, 400, { ok: false, mode: 'live', error: data.error?.message || 'Graph API verification failed', details: data });
        } catch (err) {
          return sendJson(res, 500, { ok: false, mode: 'live', error: err.message });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        mode: 'simulator',
        details: {
          verified_name: settings.business_name,
          display_phone_number: settings.display_phone,
          quality_rating: 'GREEN',
          messaging_limit_tier: `TIER_${settings.tier_limit || 1000}`,
          webhook_status: 'ACTIVE',
        },
      });
    }

    // 4. Templates & Approvals
    if (method === 'GET' && pathname === '/api/templates') {
      const rows = db.prepare('SELECT * FROM templates ORDER BY id DESC').all();
      return sendJson(res, 200, rows);
    }

    if (method === 'POST' && pathname === '/api/templates') {
      const body = await readJson(req);
      const cleanName = String(body.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_{2,}/g, '_')
        .replace(/^_|_$/g, '');
      if (!cleanName || !body.body) {
        return sendJson(res, 400, { error: 'Template name and body are required' });
      }
      const info = db.prepare(`
        INSERT INTO templates (name, category, language, header_type, header_text, body, footer, buttons_json, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanName,
        body.category || 'MARKETING',
        body.language || 'en_US',
        body.header_type || 'NONE',
        body.header_text || '',
        body.body,
        body.footer || '',
        JSON.stringify(body.buttons || []),
        'PENDING'
      );
      const created = db.prepare('SELECT * FROM templates WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, created);
    }

    const tplReviewMatch = pathname.match(/^\/api\/templates\/(\d+)\/simulate-review$/);
    if (method === 'POST' && tplReviewMatch) {
      const id = Number(tplReviewMatch[1]);
      const body = await readJson(req);
      const decision = body.decision === 'REJECTED' ? 'REJECTED' : 'APPROVED';
      const reason = decision === 'REJECTED' ? (body.reason || 'Promotional policy check failed during Meta template review.') : '';
      db.prepare('UPDATE templates SET status = ?, rejection_reason = ? WHERE id = ?').run(decision, reason, id);
      return sendJson(res, 200, db.prepare('SELECT * FROM templates WHERE id = ?').get(id));
    }

    const tplDeleteMatch = pathname.match(/^\/api\/templates\/(\d+)$/);
    if (method === 'DELETE' && tplDeleteMatch) {
      const id = Number(tplDeleteMatch[1]);
      const inUse = db.prepare('SELECT COUNT(*) as c FROM campaigns WHERE template_id = ?').get(id).c;
      if (inUse > 0) return sendJson(res, 400, { error: 'Template is referenced by an existing campaign' });
      db.prepare('DELETE FROM templates WHERE id = ?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    // 5. Contacts, CSV/XLSX Import & Opt-out
    if (method === 'GET' && pathname === '/api/contacts/sample.csv') {
      const sample = [
        'name,phone,email,company,tags',
        'Aditi Rao,+919820445566,aditi@orbit.in,Orbit Labs,"VIP,Mumbai"',
        'Devansh Mehta,+919845112233,devansh@spark.io,SparkHQ,"Lead,SaaS"',
        'Nisha Verma,+919811778899,nisha@bright.co,BrightCo,"Trial,Delhi"',
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="whatsapp_contacts_sample.csv"',
      });
      return res.end(sample);
    }

    if (method === 'GET' && pathname === '/api/contacts') {
      const tag = parsedUrl.searchParams.get('tag') || '';
      const optFilter = parsedUrl.searchParams.get('opt') || 'all';
      const search = (parsedUrl.searchParams.get('search') || '').trim().toLowerCase();

      let rows = db.prepare('SELECT * FROM contacts ORDER BY id DESC').all();
      if (tag) {
        rows = rows.filter((c) => JSON.parse(c.tags_json || '[]').includes(tag));
      }
      if (optFilter === 'active') rows = rows.filter((c) => c.opted_out === 0);
      if (optFilter === 'opted_out') rows = rows.filter((c) => c.opted_out === 1);
      if (search) {
        rows = rows.filter(
          (c) =>
            c.name.toLowerCase().includes(search) ||
            c.phone.toLowerCase().includes(search) ||
            c.company.toLowerCase().includes(search) ||
            c.email.toLowerCase().includes(search)
        );
      }
      return sendJson(res, 200, rows);
    }

    if (method === 'POST' && pathname === '/api/contacts') {
      const body = await readJson(req);
      const phone = normalizePhone(body.phone);
      if (!phone || !body.name) return sendJson(res, 400, { error: 'Valid name and E.164 phone are required' });
      const tags = Array.isArray(body.tags)
        ? body.tags
        : String(body.tags || '').split(',').map((s) => s.trim()).filter(Boolean);
      db.prepare(`
        INSERT INTO contacts (name, phone, email, company, tags_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(phone) DO UPDATE SET
          name = excluded.name,
          email = excluded.email,
          company = excluded.company,
          tags_json = excluded.tags_json
      `).run(body.name.trim(), phone, body.email || '', body.company || '', JSON.stringify(tags));
      return sendJson(res, 201, db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone));
    }

    if (method === 'POST' && pathname === '/api/contacts/import') {
      const body = await readJson(req);
      const { filename = 'upload.csv', contentBase64 = '', defaultTag = '' } = body;
      if (!contentBase64) return sendJson(res, 400, { error: 'File content is required' });
      const buf = Buffer.from(contentBase64, 'base64');
      const isXlsx = filename.toLowerCase().endsWith('.xlsx');
      const parsed = isXlsx ? parseXLSX(buf) : parseCSV(buf.toString('utf8'));

      let imported = 0;
      let updated = 0;
      let invalid = 0;
      const upsert = db.prepare(`
        INSERT INTO contacts (name, phone, email, company, tags_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(phone) DO UPDATE SET
          name = excluded.name,
          email = COALESCE(NULLIF(excluded.email, ''), contacts.email),
          company = COALESCE(NULLIF(excluded.company, ''), contacts.company),
          tags_json = excluded.tags_json
      `);

      for (const row of parsed) {
        const rawPhone = row.phone || row.mobile || row.whatsapp || row.number || '';
        const phone = normalizePhone(rawPhone);
        const name = (row.name || row.full_name || row.contact || '').trim();
        if (!phone || !name) {
          invalid++;
          continue;
        }
        const existing = db.prepare('SELECT id, tags_json FROM contacts WHERE phone = ?').get(phone);
        const rowTags = String(row.tags || row.segment || '')
          .split(/[,;|]/)
          .map((t) => t.trim())
          .filter(Boolean);
        if (defaultTag && !rowTags.includes(defaultTag)) rowTags.push(defaultTag);
        if (existing) {
          const mergedTags = Array.from(new Set([...JSON.parse(existing.tags_json || '[]'), ...rowTags]));
          upsert.run(name, phone, row.email || '', row.company || '', JSON.stringify(mergedTags));
          updated++;
        } else {
          upsert.run(name, phone, row.email || '', row.company || '', JSON.stringify(rowTags));
          imported++;
        }
      }
      return sendJson(res, 200, { totalRows: parsed.length, imported, updated, invalid });
    }

    const optMatch = pathname.match(/^\/api\/contacts\/(\d+)\/optout$/);
    if (method === 'PATCH' && optMatch) {
      const id = Number(optMatch[1]);
      const body = await readJson(req);
      const optedOut = body.opted_out ? 1 : 0;
      const reason = optedOut ? (body.reason || 'Manual opt-out in panel') : '';
      db.prepare('UPDATE contacts SET opted_out = ?, opt_out_reason = ? WHERE id = ?').run(optedOut, reason, id);
      return sendJson(res, 200, db.prepare('SELECT * FROM contacts WHERE id = ?').get(id));
    }

    if (method === 'POST' && pathname === '/api/contacts/bulk-tag') {
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const tag = String(body.tag || '').trim();
      if (!tag || ids.length === 0) return sendJson(res, 400, { error: 'Contact IDs and tag required' });
      const upd = db.prepare('UPDATE contacts SET tags_json = ? WHERE id = ?');
      for (const id of ids) {
        const ct = db.prepare('SELECT tags_json FROM contacts WHERE id = ?').get(id);
        if (!ct) continue;
        const tags = Array.from(new Set([...JSON.parse(ct.tags_json || '[]'), tag]));
        upd.run(JSON.stringify(tags), id);
      }
      return sendJson(res, 200, { ok: true, count: ids.length });
    }

    const ctDelMatch = pathname.match(/^\/api\/contacts\/(\d+)$/);
    if (method === 'DELETE' && ctDelMatch) {
      db.prepare('DELETE FROM contacts WHERE id = ?').run(Number(ctDelMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // 6. Segments
    if (method === 'GET' && pathname === '/api/segments') {
      const segs = db.prepare('SELECT * FROM segments ORDER BY id ASC').all();
      const allContacts = db.prepare('SELECT tags_json, opted_out FROM contacts').all();
      const enriched = segs.map((s) => {
        const count = allContacts.filter((c) => {
          if (s.exclude_opted_out && c.opted_out) return false;
          if (!s.filter_tag) return true;
          return JSON.parse(c.tags_json || '[]').includes(s.filter_tag);
        }).length;
        return { ...s, contact_count: count };
      });
      return sendJson(res, 200, enriched);
    }

    if (method === 'POST' && pathname === '/api/segments') {
      const body = await readJson(req);
      if (!body.name) return sendJson(res, 400, { error: 'Segment name required' });
      const info = db.prepare('INSERT INTO segments (name, description, filter_tag, exclude_opted_out) VALUES (?, ?, ?, ?)')
        .run(body.name.trim(), body.description || '', body.filter_tag || '', body.exclude_opted_out !== false ? 1 : 0);
      return sendJson(res, 201, db.prepare('SELECT * FROM segments WHERE id = ?').get(info.lastInsertRowid));
    }

    // 7. Campaigns & Queue Control
    if (method === 'GET' && pathname === '/api/campaigns') {
      const rows = db.prepare(`
        SELECT c.*, t.name as template_name, t.body as template_body, f.name as followup_name
        FROM campaigns c
        JOIN templates t ON t.id = c.template_id
        LEFT JOIN followup_rules f ON f.id = c.followup_rule_id
        ORDER BY c.id DESC
      `).all();
      return sendJson(res, 200, rows);
    }

    if (method === 'POST' && pathname === '/api/campaigns') {
      const body = await readJson(req);
      if (!body.name || !body.template_id) return sendJson(res, 400, { error: 'Campaign name and template are required' });
      const tpl = db.prepare('SELECT * FROM templates WHERE id = ?').get(Number(body.template_id));
      if (!tpl) return sendJson(res, 404, { error: 'Template not found' });
      if (tpl.status !== 'APPROVED') {
        return sendJson(res, 400, { error: `Template "${tpl.name}" is ${tpl.status}. Only APPROVED templates can be sent via WhatsApp Cloud API.` });
      }

      const isScheduled = Boolean(body.scheduled_at);
      const status = isScheduled ? 'SCHEDULED' : 'RUNNING';
      const nowIso = new Date().toISOString();
      const info = db.prepare(`
        INSERT INTO campaigns (name, template_id, segment_tag, variable_map_json, status, rate_limit_per_sec, scheduled_at, started_at, followup_rule_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        body.name.trim(),
        tpl.id,
        body.segment_tag || '',
        JSON.stringify(body.variable_map || {}),
        status,
        Math.max(1, Math.min(80, Number(body.rate_limit_per_sec || 10))),
        isScheduled ? new Date(body.scheduled_at).toISOString() : null,
        isScheduled ? null : nowIso,
        body.followup_rule_id ? Number(body.followup_rule_id) : null
      );

      const campId = Number(info.lastInsertRowid);
      const summary = enqueueCampaignMessages(campId);
      const created = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campId);
      broadcastEvent('campaign_update', created);
      return sendJson(res, 201, { campaign: created, summary });
    }

    const campActionMatch = pathname.match(/^\/api\/campaigns\/(\d+)\/action$/);
    if (method === 'POST' && campActionMatch) {
      const id = Number(campActionMatch[1]);
      const body = await readJson(req);
      const camp = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
      if (!camp) return sendJson(res, 404, { error: 'Campaign not found' });

      if (body.action === 'pause' && camp.status === 'RUNNING') {
        db.prepare("UPDATE campaigns SET status = 'PAUSED' WHERE id = ?").run(id);
      } else if (body.action === 'resume' && camp.status === 'PAUSED') {
        db.prepare("UPDATE campaigns SET status = 'RUNNING', started_at = COALESCE(started_at, ?) WHERE id = ?")
          .run(new Date().toISOString(), id);
      } else if (body.action === 'cancel' && ['RUNNING', 'PAUSED', 'SCHEDULED'].includes(camp.status)) {
        db.prepare("UPDATE campaigns SET status = 'CANCELLED', completed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
        db.prepare("UPDATE campaign_messages SET status = 'SKIPPED', error_code = 'CANCELLED', error_message = 'Campaign cancelled by operator' WHERE campaign_id = ? AND status = 'QUEUED'").run(id);
      }
      recomputeCampaignCounts(id);
      return sendJson(res, 200, db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id));
    }

    // 8. Follow-up Rules
    if (method === 'GET' && pathname === '/api/followups') {
      const rows = db.prepare(`
        SELECT f.*, t.name as template_name
        FROM followup_rules f
        JOIN templates t ON t.id = f.followup_template_id
        ORDER BY f.id DESC
      `).all();
      return sendJson(res, 200, rows);
    }

    if (method === 'POST' && pathname === '/api/followups') {
      const body = await readJson(req);
      if (!body.name || !body.followup_template_id) return sendJson(res, 400, { error: 'Rule name and template required' });
      const info = db.prepare(`
        INSERT INTO followup_rules (name, trigger_type, delay_seconds, keyword, followup_template_id, active)
        VALUES (?, ?, ?, ?, ?, 1)
      `).run(
        body.name.trim(),
        body.trigger_type === 'KEYWORD_REPLY' ? 'KEYWORD_REPLY' : 'NO_READ',
        Number(body.delay_seconds || 15),
        body.keyword || '',
        Number(body.followup_template_id)
      );
      return sendJson(res, 201, db.prepare('SELECT * FROM followup_rules WHERE id = ?').get(info.lastInsertRowid));
    }

    const fuToggleMatch = pathname.match(/^\/api\/followups\/(\d+)\/toggle$/);
    if (method === 'PATCH' && fuToggleMatch) {
      const id = Number(fuToggleMatch[1]);
      db.prepare('UPDATE followup_rules SET active = CASE WHEN active = 1 THEN 0 ELSE 1 END WHERE id = ?').run(id);
      return sendJson(res, 200, db.prepare('SELECT * FROM followup_rules WHERE id = ?').get(id));
    }

    const fuDelMatch = pathname.match(/^\/api\/followups\/(\d+)$/);
    if (method === 'DELETE' && fuDelMatch) {
      db.prepare('DELETE FROM followup_rules WHERE id = ?').run(Number(fuDelMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // 9. Message Logs & Failure Export
    if (method === 'GET' && pathname === '/api/messages') {
      const campaignId = parsedUrl.searchParams.get('campaign_id') || '';
      const status = parsedUrl.searchParams.get('status') || '';
      const search = (parsedUrl.searchParams.get('search') || '').trim().toLowerCase();

      let sql = `
        SELECT cm.*, c.name as campaign_name
        FROM campaign_messages cm
        JOIN campaigns c ON c.id = cm.campaign_id
        WHERE 1=1
      `;
      const params = [];
      if (campaignId) {
        sql += ' AND cm.campaign_id = ?';
        params.push(Number(campaignId));
      }
      if (status) {
        sql += ' AND cm.status = ?';
        params.push(status);
      }
      sql += ' ORDER BY cm.id DESC LIMIT 250';
      let rows = db.prepare(sql).all(...params);
      if (search) {
        rows = rows.filter(
          (r) =>
            r.contact_name.toLowerCase().includes(search) ||
            r.phone.toLowerCase().includes(search) ||
            (r.wamid || '').toLowerCase().includes(search) ||
            (r.error_code || '').toLowerCase().includes(search)
        );
      }
      return sendJson(res, 200, rows);
    }

    if (method === 'GET' && pathname === '/api/messages/export.csv') {
      const rows = db.prepare(`
        SELECT cm.id, c.name as campaign_name, cm.contact_name, cm.phone, cm.status, cm.wamid, cm.is_followup, cm.error_code, cm.error_message, cm.sent_at, cm.delivered_at, cm.read_at
        FROM campaign_messages cm
        JOIN campaigns c ON c.id = cm.campaign_id
        ORDER BY cm.id DESC
      `).all();
      const header = 'id,campaign,contact_name,phone,status,wamid,is_followup,error_code,error_message,sent_at,delivered_at,read_at';
      const lines = rows.map((r) =>
        [r.id, r.campaign_name, r.contact_name, r.phone, r.status, r.wamid, r.is_followup, r.error_code, r.error_message, r.sent_at, r.delivered_at, r.read_at]
          .map(csvEscape)
          .join(',')
      );
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="whatsapp_campaign_report.csv"',
      });
      return res.end([header, ...lines].join('\n'));
    }

    // 10. Official WhatsApp Cloud API Webhook Endpoint (GET verify + POST events)
    if (method === 'GET' && pathname === '/api/webhooks/whatsapp') {
      const mode = parsedUrl.searchParams.get('hub.mode');
      const token = parsedUrl.searchParams.get('hub.verify_token');
      const challenge = parsedUrl.searchParams.get('hub.challenge');
      const settings = getSettingsMap();
      if (mode === 'subscribe' && token === settings.verify_token) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(challenge || 'OK');
      }
      return sendJson(res, 403, { error: 'Webhook verification token mismatch' });
    }

    if (method === 'POST' && pathname === '/api/webhooks/whatsapp') {
      const payload = await readJson(req);
      const count = processWebhookPayload(payload);
      return sendJson(res, 200, { status: 'EVENT_RECEIVED', processed: count });
    }

    if (method === 'GET' && pathname === '/api/webhooks/events') {
      const rows = db.prepare('SELECT * FROM webhook_events ORDER BY id DESC LIMIT 60').all();
      return sendJson(res, 200, rows);
    }

    if (method === 'POST' && pathname === '/api/webhooks/simulate-reply') {
      const body = await readJson(req);
      const phone = normalizePhone(body.phone || '+919820112233');
      const text = String(body.text || 'Talk to Sales').trim();
      const payload = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: getSettingsMap().waba_id,
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  messages: [
                    {
                      from: phone.replace('+', ''),
                      id: `wamid.SIMREPLY${Date.now()}`,
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: 'text',
                      text: { body: text },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const count = processWebhookPayload(payload);
      return sendJson(res, 200, { ok: true, processed: count, payload });
    }

    // 11. Serve static frontend files
    let filePath = pathname === '/' ? '/index.html' : pathname;
    const safePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);
    if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return fs.createReadStream(fullPath).pipe(res);
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Another instance may already be running at http://127.0.0.1:${PORT}, or run with PORT=3457 npm start.`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  console.log(`WhatsApp Bulk Messaging Panel running at http://${HOST}:${PORT}`);
});
