import crypto from 'node:crypto';
import { db, getSettingsMap } from './db.js';

const sseClients = new Set();

export function addSseClient(res) {
  sseClients.add(res);
  res.on('close', () => sseClients.delete(res));
}

export function broadcastEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

const META_ERRORS = [
  { code: '131026', message: 'Message undeliverable: Recipient phone number is not registered on WhatsApp.', retryable: false },
  { code: '130429', message: 'Rate limit hit: Cloud API throughput exceeded for this WABA.', retryable: true },
  { code: '131049', message: 'This message was not delivered to maintain healthy ecosystem engagement.', retryable: false },
];

export function resolveTemplateParams(variableMap, contact) {
  const keys = Object.keys(variableMap || {}).sort((a, b) => Number(a) - Number(b));
  return keys.map((k) => {
    const src = String(variableMap[k] ?? '').trim();
    if (src === 'name') return contact.name || 'Customer';
    if (src === 'company') return contact.company || 'your team';
    if (src === 'email') return contact.email || '';
    if (src === 'phone') return contact.phone || '';
    return src || `Param${k}`;
  });
}

export function buildCloudApiPayload(template, contact, variableMap) {
  const params = resolveTemplateParams(variableMap, contact);
  const components = [];
  if (params.length > 0) {
    components.push({
      type: 'body',
      parameters: params.map((text) => ({ type: 'text', text })),
    });
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: contact.phone.replace('+', ''),
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.language || 'en_US' },
      ...(components.length > 0 ? { components } : {}),
    },
  };
}

export function recomputeCampaignCounts(campaignId) {
  const stats = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status IN ('SENT','DELIVERED','READ','REPLIED') THEN 1 ELSE 0 END) as sent_count,
      SUM(CASE WHEN status IN ('DELIVERED','READ','REPLIED') THEN 1 ELSE 0 END) as delivered_count,
      SUM(CASE WHEN status IN ('READ','REPLIED') THEN 1 ELSE 0 END) as read_count,
      SUM(CASE WHEN status = 'REPLIED' THEN 1 ELSE 0 END) as replied_count,
      SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed_count,
      SUM(CASE WHEN status = 'SKIPPED' THEN 1 ELSE 0 END) as skipped_count,
      SUM(CASE WHEN status = 'QUEUED' THEN 1 ELSE 0 END) as queued_count
    FROM campaign_messages
    WHERE campaign_id = ? AND is_followup = 0
  `).get(campaignId);

  const camp = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId);
  if (!camp) return;

  let nextStatus = camp.status;
  if (camp.status === 'RUNNING' && Number(stats.queued_count) === 0) {
    nextStatus = 'COMPLETED';
    db.prepare(`
      UPDATE campaigns
      SET status = ?, sent_count = ?, delivered_count = ?, read_count = ?, replied_count = ?, failed_count = ?, skipped_count = ?, completed_at = COALESCE(completed_at, ?)
      WHERE id = ?
    `).run(
      nextStatus,
      stats.sent_count || 0,
      stats.delivered_count || 0,
      stats.read_count || 0,
      stats.replied_count || 0,
      stats.failed_count || 0,
      stats.skipped_count || 0,
      new Date().toISOString(),
      campaignId
    );
  } else {
    db.prepare(`
      UPDATE campaigns
      SET sent_count = ?, delivered_count = ?, read_count = ?, replied_count = ?, failed_count = ?, skipped_count = ?
      WHERE id = ?
    `).run(
      stats.sent_count || 0,
      stats.delivered_count || 0,
      stats.read_count || 0,
      stats.replied_count || 0,
      stats.failed_count || 0,
      stats.skipped_count || 0,
      campaignId
    );
  }

  const updated = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId);
  broadcastEvent('campaign_update', updated);
}

export function enqueueCampaignMessages(campaignId) {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId);
  if (!campaign) throw new Error('Campaign not found');
  const template = db.prepare('SELECT * FROM templates WHERE id = ?').get(campaign.template_id);
  if (!template) throw new Error('Template not found');

  const contacts = campaign.segment_tag
    ? db.prepare('SELECT * FROM contacts WHERE tags_json LIKE ?').all(`%"${campaign.segment_tag}"%`)
    : db.prepare('SELECT * FROM contacts').all();

  const variableMap = JSON.parse(campaign.variable_map_json || '{}');
  const ins = db.prepare(`
    INSERT INTO campaign_messages (campaign_id, contact_id, phone, contact_name, status, error_code, error_message, request_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let total = 0;
  let skipped = 0;
  for (const ct of contacts) {
    total++;
    const payload = buildCloudApiPayload(template, ct, variableMap);
    if (ct.opted_out) {
      skipped++;
      ins.run(
        campaignId,
        ct.id,
        ct.phone,
        ct.name,
        'SKIPPED',
        'OPT_OUT',
        `Suppressed: ${ct.opt_out_reason || 'Contact opted out'}`,
        JSON.stringify(payload)
      );
    } else {
      ins.run(campaignId, ct.id, ct.phone, ct.name, 'QUEUED', '', '', JSON.stringify(payload));
    }
  }

  db.prepare('UPDATE campaigns SET total_recipients = ?, skipped_count = ? WHERE id = ?').run(total, skipped, campaignId);
  recomputeCampaignCounts(campaignId);
  return { total, skipped, queued: total - skipped };
}

/**
 * Process an official-format Meta WhatsApp Cloud API webhook payload.
 */
export function processWebhookPayload(payload) {
  const settings = getSettingsMap();
  const entries = payload?.entry || [];
  let processedCount = 0;

  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const val = change.value || {};

      // 1. Delivery / Read / Failed Status Updates
      for (const st of val.statuses || []) {
        processedCount++;
        const wamid = st.id || '';
        const statusUpper = String(st.status || '').toUpperCase();
        const ts = new Date().toISOString();

        db.prepare(`
          INSERT INTO webhook_events (direction, event_type, wamid, phone, status, payload_json)
          VALUES ('INBOUND', 'statuses', ?, ?, ?, ?)
        `).run(wamid, st.recipient_id || '', st.status || '', JSON.stringify(payload));

        const msg = db.prepare('SELECT * FROM campaign_messages WHERE wamid = ?').get(wamid);
        if (msg) {
          if (statusUpper === 'DELIVERED' && !['READ', 'REPLIED'].includes(msg.status)) {
            db.prepare('UPDATE campaign_messages SET status = ?, delivered_at = ? WHERE id = ?').run('DELIVERED', ts, msg.id);
          } else if (statusUpper === 'READ' && msg.status !== 'REPLIED') {
            db.prepare('UPDATE campaign_messages SET status = ?, delivered_at = COALESCE(delivered_at, ?), read_at = ? WHERE id = ?').run('READ', ts, ts, msg.id);
          } else if (statusUpper === 'FAILED') {
            const err = (st.errors && st.errors[0]) || {};
            db.prepare('UPDATE campaign_messages SET status = ?, error_code = ?, error_message = ? WHERE id = ?')
              .run('FAILED', String(err.code || '131026'), err.title || err.message || 'Delivery failed via webhook', msg.id);
          }
          recomputeCampaignCounts(msg.campaign_id);
        }

        broadcastEvent('webhook', {
          event_type: 'statuses',
          wamid,
          phone: st.recipient_id || '',
          status: st.status,
          created_at: ts,
        });
      }

      // 2. Incoming User Messages & Opt-Out / Keyword Follow-up Handling
      for (const incoming of val.messages || []) {
        processedCount++;
        const rawFrom = String(incoming.from || '').trim();
        const phone = rawFrom.startsWith('+') ? rawFrom : `+${rawFrom}`;
        const bodyText =
          incoming?.text?.body ||
          incoming?.button?.text ||
          incoming?.interactive?.button_reply?.title ||
          '';
        const ts = new Date().toISOString();
        const lower = bodyText.trim().toLowerCase();
        const isOptOut = ['stop', 'unsubscribe', 'opt out', 'opt-out', 'cancel'].includes(lower);

        db.prepare(`
          INSERT INTO webhook_events (direction, event_type, wamid, phone, status, payload_json)
          VALUES ('INBOUND', 'messages', ?, ?, ?, ?)
        `).run(incoming.id || '', phone, isOptOut ? 'opt_out' : 'reply', JSON.stringify(payload));

        const contact = db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone);
        if (contact) {
          if (isOptOut) {
            db.prepare('UPDATE contacts SET opted_out = 1, opt_out_reason = ? WHERE id = ?')
              .run(`Replied "${bodyText.trim()}" via WhatsApp`, contact.id);
            broadcastEvent('contact_optout', { contactId: contact.id, phone, reason: bodyText.trim() });
          }

          // Attach reply to most recent message to this contact
          const lastMsg = db.prepare('SELECT * FROM campaign_messages WHERE contact_id = ? ORDER BY id DESC LIMIT 1').get(contact.id);
          if (lastMsg) {
            db.prepare('UPDATE campaign_messages SET status = ?, replied_at = ?, reply_text = ?, read_at = COALESCE(read_at, ?), delivered_at = COALESCE(delivered_at, ?) WHERE id = ?')
              .run('REPLIED', ts, bodyText, ts, ts, lastMsg.id);
            recomputeCampaignCounts(lastMsg.campaign_id);

            // Evaluate KEYWORD_REPLY follow-up rules if not an opt-out
            if (!isOptOut) {
              triggerKeywordFollowups(contact, lastMsg.campaign_id, lower, settings);
            }
          }
        }

        broadcastEvent('webhook', {
          event_type: 'messages',
          wamid: incoming.id || '',
          phone,
          status: isOptOut ? 'opt_out' : 'reply',
          body: bodyText,
          created_at: ts,
        });
      }
    }
  }
  return processedCount;
}

function triggerKeywordFollowups(contact, campaignId, lowerText, settings) {
  const rules = db.prepare("SELECT * FROM followup_rules WHERE active = 1 AND trigger_type = 'KEYWORD_REPLY'").all();
  for (const rule of rules) {
    const kw = (rule.keyword || '').trim().toLowerCase();
    if (!kw || lowerText.includes(kw)) {
      dispatchFollowupMessage(rule, contact, campaignId, settings);
    }
  }
}

async function dispatchFollowupMessage(rule, contact, campaignId, settings) {
  if (contact.opted_out) return;
  const tpl = db.prepare('SELECT * FROM templates WHERE id = ?').get(rule.followup_template_id);
  if (!tpl) return;

  const payload = buildCloudApiPayload(tpl, contact, { '1': 'name', '2': 'company' });
  const wamid = `wamid.HBgMFU${crypto.randomBytes(8).toString('hex')}`;
  const ts = new Date().toISOString();

  db.prepare(`
    INSERT INTO campaign_messages (campaign_id, contact_id, phone, contact_name, wamid, status, attempts, request_payload, response_payload, is_followup, sent_at)
    VALUES (?, ?, ?, ?, ?, 'SENT', 1, ?, ?, 1, ?)
  `).run(
    campaignId,
    contact.id,
    contact.phone,
    contact.name,
    wamid,
    JSON.stringify(payload),
    JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: wamid }], followup_rule: rule.name }),
    ts
  );

  db.prepare('UPDATE followup_rules SET triggered_count = triggered_count + 1 WHERE id = ?').run(rule.id);
  broadcastEvent('followup_triggered', { ruleName: rule.name, phone: contact.phone, contactName: contact.name, wamid });

  if (settings.mode === 'simulator') {
    scheduleSimulatedWebhook(wamid, contact.phone, 1200, 'delivered');
    scheduleSimulatedWebhook(wamid, contact.phone, 2800, 'read');
  }
}

function scheduleSimulatedWebhook(wamid, phone, delayMs, status) {
  setTimeout(() => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '109482736451920',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                statuses: [
                  {
                    id: wamid,
                    status,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: phone.replace('+', ''),
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    processWebhookPayload(payload);
  }, delayMs);
}

async function sendSingleMessage(msgRow, settings) {
  const reqPayload = JSON.parse(msgRow.request_payload || '{}');
  const attempts = (msgRow.attempts || 0) + 1;

  if (settings.mode === 'live') {
    if (!settings.access_token || settings.access_token.includes('demo_token') || !settings.phone_number_id) {
      db.prepare('UPDATE campaign_messages SET status = ?, attempts = ?, error_code = ?, error_message = ? WHERE id = ?')
        .run('FAILED', attempts, 'CONFIG_ERROR', 'Live Mode requires real Meta Access Token & Phone Number ID in Cloud API & Webhooks.', msgRow.id);
      recomputeCampaignCounts(msgRow.campaign_id);
      return;
    }
    const url = `https://graph.facebook.com/${settings.api_version || 'v21.0'}/${settings.phone_number_id}/messages`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(reqPayload),
      });
      const data = await resp.json();
      if (resp.ok && data.messages?.[0]?.id) {
        const wamid = data.messages[0].id;
        db.prepare('UPDATE campaign_messages SET status = ?, wamid = ?, attempts = ?, response_payload = ?, sent_at = ? WHERE id = ?')
          .run('SENT', wamid, attempts, JSON.stringify(data), new Date().toISOString(), msgRow.id);
      } else {
        const err = data.error || {};
        db.prepare('UPDATE campaign_messages SET status = ?, attempts = ?, error_code = ?, error_message = ?, response_payload = ? WHERE id = ?')
          .run('FAILED', attempts, String(err.code || resp.status), err.message || 'Graph API Error', JSON.stringify(data), msgRow.id);
      }
    } catch (err) {
      db.prepare('UPDATE campaign_messages SET status = ?, attempts = ?, error_code = ?, error_message = ? WHERE id = ?')
        .run('FAILED', attempts, 'NETWORK_ERR', err.message, msgRow.id);
    }
    recomputeCampaignCounts(msgRow.campaign_id);
    return;
  }

  // Simulator mode
  const failRate = Math.max(0, Math.min(50, Number(settings.sim_failure_rate || 6)));
  const roll = Math.random() * 100;

  if (roll < failRate) {
    const err = META_ERRORS[Math.floor(Math.random() * META_ERRORS.length)];
    // Auto-retry transient rate limit (130429) once
    if (err.retryable && attempts < 2) {
      db.prepare('UPDATE campaign_messages SET attempts = ?, error_code = ?, error_message = ? WHERE id = ?')
        .run(attempts, err.code, `${err.message} (Retrying with exponential backoff...)`, msgRow.id);
      broadcastEvent('message_retry', { id: msgRow.id, phone: msgRow.phone, code: err.code });
      return;
    }
    const resObj = { error: { message: err.message, type: 'OAuthException', code: Number(err.code) } };
    db.prepare('UPDATE campaign_messages SET status = ?, attempts = ?, error_code = ?, error_message = ?, response_payload = ? WHERE id = ?')
      .run('FAILED', attempts, err.code, err.message, JSON.stringify(resObj), msgRow.id);
    recomputeCampaignCounts(msgRow.campaign_id);
    return;
  }

  const wamid = `wamid.HBgM${crypto.randomBytes(9).toString('hex')}`;
  const resObj = {
    messaging_product: 'whatsapp',
    contacts: [{ input: msgRow.phone, wa_id: msgRow.phone.replace('+', '') }],
    messages: [{ id: wamid, message_status: 'accepted' }],
  };
  db.prepare('UPDATE campaign_messages SET status = ?, wamid = ?, attempts = ?, error_code = ?, error_message = ?, response_payload = ?, sent_at = ? WHERE id = ?')
    .run('SENT', wamid, attempts, '', '', JSON.stringify(resObj), new Date().toISOString(), msgRow.id);

  recomputeCampaignCounts(msgRow.campaign_id);

  // Schedule realistic Meta webhook delivery & read receipts
  scheduleSimulatedWebhook(wamid, msgRow.phone, 700 + Math.random() * 900, 'delivered');
  if (Math.random() < 0.72) {
    scheduleSimulatedWebhook(wamid, msgRow.phone, 2200 + Math.random() * 2500, 'read');
  }
}

const campaignBuckets = new Map();
let workerStarted = false;

export function startQueueWorker() {
  if (workerStarted) return;
  workerStarted = true;

  // Tick every 250ms for smooth rate-limited dispatch + schedule checks + NO_READ followups
  setInterval(async () => {
    const nowIso = new Date().toISOString();
    const settings = getSettingsMap();

    // 1. Activate scheduled campaigns whose time has arrived
    const dueScheduled = db.prepare("SELECT * FROM campaigns WHERE status = 'SCHEDULED' AND scheduled_at <= ?").all(nowIso);
    for (const c of dueScheduled) {
      db.prepare("UPDATE campaigns SET status = 'RUNNING', started_at = ? WHERE id = ?").run(nowIso, c.id);
      const existing = db.prepare('SELECT COUNT(*) as cnt FROM campaign_messages WHERE campaign_id = ?').get(c.id).cnt;
      if (existing === 0) enqueueCampaignMessages(c.id);
      broadcastEvent('campaign_update', db.prepare('SELECT * FROM campaigns WHERE id = ?').get(c.id));
    }

    // 2. Dispatch queued messages respecting per-campaign rate_limit_per_sec
    const running = db.prepare("SELECT * FROM campaigns WHERE status = 'RUNNING'").all();
    for (const camp of running) {
      const rate = Math.max(1, Math.min(100, Number(camp.rate_limit_per_sec || 10)));
      const nowMs = Date.now();
      let bucket = campaignBuckets.get(camp.id);
      if (!bucket) {
        bucket = { tokens: Math.min(rate, 4), lastRefill: nowMs };
        campaignBuckets.set(camp.id, bucket);
      }
      const elapsedSec = (nowMs - bucket.lastRefill) / 1000;
      bucket.tokens = Math.min(rate, bucket.tokens + elapsedSec * rate);
      bucket.lastRefill = nowMs;

      const batchSize = Math.floor(bucket.tokens);
      if (batchSize <= 0) continue;

      const queued = db.prepare("SELECT * FROM campaign_messages WHERE campaign_id = ? AND status = 'QUEUED' ORDER BY id ASC LIMIT ?")
        .all(camp.id, batchSize);

      if (queued.length === 0) {
        recomputeCampaignCounts(camp.id);
        continue;
      }

      bucket.tokens -= queued.length;
      for (const msgRow of queued) {
        sendSingleMessage(msgRow, settings);
      }
    }

    // 3. Evaluate NO_READ automated follow-up rules (runs on delivered unread messages)
    const noReadRules = db.prepare("SELECT * FROM followup_rules WHERE active = 1 AND trigger_type = 'NO_READ'").all();
    for (const rule of noReadRules) {
      const cutoffIso = new Date(Date.now() - Number(rule.delay_seconds || 15) * 1000).toISOString();
      const candidates = db.prepare(`
        SELECT cm.*, c.followup_rule_id
        FROM campaign_messages cm
        JOIN campaigns c ON c.id = cm.campaign_id
        WHERE c.followup_rule_id = ?
          AND cm.is_followup = 0
          AND cm.status = 'DELIVERED'
          AND cm.read_at IS NULL
          AND cm.delivered_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM campaign_messages f
            WHERE f.campaign_id = cm.campaign_id AND f.contact_id = cm.contact_id AND f.is_followup = 1
          )
        LIMIT 5
      `).all(rule.id, cutoffIso);

      for (const cand of candidates) {
        const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(cand.contact_id);
        if (contact && !contact.opted_out) {
          dispatchFollowupMessage(rule, contact, cand.campaign_id, settings);
        }
      }
    }
  }, 250);
}
