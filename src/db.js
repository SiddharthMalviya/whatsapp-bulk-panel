import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'wa_panel.sqlite');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL DEFAULT 'MARKETING',
    language TEXT NOT NULL DEFAULT 'en_US',
    header_type TEXT NOT NULL DEFAULT 'NONE',
    header_text TEXT DEFAULT '',
    body TEXT NOT NULL,
    footer TEXT DEFAULT '',
    buttons_json TEXT DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'PENDING',
    rejection_reason TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    email TEXT DEFAULT '',
    company TEXT DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    opted_out INTEGER NOT NULL DEFAULT 0,
    opt_out_reason TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT DEFAULT '',
    filter_tag TEXT DEFAULT '',
    exclude_opted_out INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    template_id INTEGER NOT NULL,
    segment_tag TEXT DEFAULT '',
    variable_map_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'DRAFT',
    rate_limit_per_sec INTEGER NOT NULL DEFAULT 10,
    scheduled_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    total_recipients INTEGER NOT NULL DEFAULT 0,
    sent_count INTEGER NOT NULL DEFAULT 0,
    delivered_count INTEGER NOT NULL DEFAULT 0,
    read_count INTEGER NOT NULL DEFAULT 0,
    replied_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    followup_rule_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (template_id) REFERENCES templates(id)
  );

  CREATE TABLE IF NOT EXISTS campaign_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    contact_id INTEGER NOT NULL,
    phone TEXT NOT NULL,
    contact_name TEXT NOT NULL,
    wamid TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'QUEUED',
    attempts INTEGER NOT NULL DEFAULT 0,
    error_code TEXT DEFAULT '',
    error_message TEXT DEFAULT '',
    request_payload TEXT DEFAULT '{}',
    response_payload TEXT DEFAULT '{}',
    is_followup INTEGER NOT NULL DEFAULT 0,
    queued_at TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at TEXT,
    delivered_at TEXT,
    read_at TEXT,
    replied_at TEXT,
    reply_text TEXT DEFAULT '',
    FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS followup_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    trigger_type TEXT NOT NULL, -- 'NO_READ' | 'KEYWORD_REPLY'
    delay_seconds INTEGER NOT NULL DEFAULT 15,
    keyword TEXT DEFAULT '',
    followup_template_id INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    triggered_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (followup_template_id) REFERENCES templates(id)
  );

  CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    direction TEXT NOT NULL DEFAULT 'INBOUND',
    event_type TEXT NOT NULL,
    wamid TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    status TEXT DEFAULT '',
    payload_json TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export function seedIfEmpty() {
  const settingsCount = db.prepare('SELECT COUNT(*) as c FROM settings').get().c;
  if (settingsCount === 0) {
    const defaults = {
      mode: 'simulator', // 'simulator' | 'live'
      waba_id: '109482736451920',
      phone_number_id: '384729104857210',
      display_phone: '+1 (555) 019-2834',
      business_name: 'PulseWA Cloud SaaS',
      api_version: 'v21.0',
      access_token: 'EAAGm0PX4ZCpsBA...demo_token',
      verify_token: 'pulsewa_verify_2026',
      app_secret: 'demo_hmac_secret',
      tier_limit: '1000', // Meta messaging tier
      default_rate_limit: '12',
      sim_failure_rate: '6', // % simulated Meta error rate
    };
    const ins = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(defaults)) ins.run(k, v);
  }

  const tplCount = db.prepare('SELECT COUNT(*) as c FROM templates').get().c;
  if (tplCount === 0) {
    const ins = db.prepare(`
      INSERT INTO templates (name, category, language, header_type, header_text, body, footer, buttons_json, status, rejection_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run(
      'diwali_flash_sale',
      'MARKETING',
      'en_US',
      'TEXT',
      'Festive Offer Live Now',
      'Hi {{1}}, unlock {{2}} off your annual {{3}} plan before midnight! Use code FESTIVE25 at checkout.',
      'Reply STOP to unsubscribe',
      JSON.stringify([{ type: 'URL', text: 'Claim Offer', url: 'https://demo.pulsewa.io/offer' }, { type: 'QUICK_REPLY', text: 'Talk to Sales' }]),
      'APPROVED',
      ''
    );
    ins.run(
      'webinar_reminder_24h',
      'UTILITY',
      'en_US',
      'TEXT',
      'Your Session Starts Tomorrow',
      'Hello {{1}}, reminder that your live walkthrough for {{2}} starts tomorrow at {{3}}. Tap below to add to calendar.',
      'PulseWA Events Team',
      JSON.stringify([{ type: 'QUICK_REPLY', text: 'Confirm Seat' }, { type: 'QUICK_REPLY', text: 'Reschedule' }]),
      'APPROVED',
      ''
    );
    ins.run(
      'gentle_followup_nudge',
      'MARKETING',
      'en_US',
      'NONE',
      '',
      'Hey {{1}}, just checking in—did you get a chance to review the {{2}} proposal we shared? Happy to answer any questions.',
      'Reply STOP to opt out',
      JSON.stringify([{ type: 'QUICK_REPLY', text: 'Yes, Call Me' }, { type: 'QUICK_REPLY', text: 'Not Interested' }]),
      'APPROVED',
      ''
    );
    ins.run(
      'order_dispatch_alert',
      'UTILITY',
      'en_US',
      'NONE',
      '',
      'Hi {{1}}, your order #{{2}} from {{3}} has been dispatched and is out for delivery.',
      'Track anytime in your portal',
      JSON.stringify([{ type: 'URL', text: 'Track Order', url: 'https://demo.pulsewa.io/track' }]),
      'PENDING',
      ''
    );
    ins.run(
      'cold_crypto_promo',
      'MARKETING',
      'en_US',
      'NONE',
      '',
      'Guaranteed 300% returns for {{1}}! Deposit today for instant rewards.',
      '',
      JSON.stringify([]),
      'REJECTED',
      'Policy Violation: Prohibited financial promise / misleading claims (Meta Category 4.2).'
    );
  }

  // Ensure Meta's default test template hello_world is always available for Live Mode testing
  db.prepare(`
    INSERT OR IGNORE INTO templates (name, category, language, header_type, header_text, body, footer, buttons_json, status, rejection_reason)
    VALUES ('hello_world', 'UTILITY', 'en_US', 'NONE', '', 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API, hosted by Meta. Thank you for taking the time to test with us.', 'WhatsApp Business Platform sample message', '[]', 'APPROVED', '')
  `).run();

  const contactCount = db.prepare('SELECT COUNT(*) as c FROM contacts').get().c;
  if (contactCount === 0) {
    const sampleContacts = [
      ['Aarav Sharma', '+919820112233', 'aarav@fintech.in', 'FinEdge Labs', ['VIP', 'Mumbai', 'Enterprise'], 0, ''],
      ['Priya Nair', '+919845098765', 'priya@cloudscale.io', 'CloudScale', ['VIP', 'Bangalore', 'SaaS'], 0, ''],
      ['Rohan Verma', '+919811223344', 'rohan@retailhub.in', 'RetailHub', ['Lead', 'Delhi'], 0, ''],
      ['Ananya Iyer', '+919894556677', 'ananya@medcore.com', 'MedCore', ['Enterprise', 'Chennai'], 0, ''],
      ['Vikram Mehta', '+919822334455', 'vikram@mehtacorp.in', 'Mehta Corp', ['VIP', 'Mumbai'], 0, ''],
      ['Sneha Kulkarni', '+919765443322', 'sneha@eduspark.in', 'EduSpark', ['Trial', 'Pune'], 0, ''],
      ['Kabir Malhotra', '+919810998877', 'kabir@buildfast.io', 'BuildFast', ['Lead', 'Delhi', 'SaaS'], 0, ''],
      ['Meera Joshi', '+919825112299', 'meera@craftly.in', 'Craftly', ['Trial', 'Ahmedabad'], 0, ''],
      ['Siddharth Rao', '+919900112233', 'sid@nexusai.dev', 'NexusAI', ['VIP', 'Bangalore', 'Enterprise'], 0, ''],
      ['Neha Kapoor', '+919818776655', 'neha@veloce.co', 'Veloce', ['Lead', 'Delhi'], 0, ''],
      ['Arjun Reddy', '+919849001122', 'arjun@hyderabiz.in', 'HyderaBiz', ['Enterprise', 'Hyderabad'], 0, ''],
      ['Pooja Deshmukh', '+919823445566', 'pooja@greengrid.in', 'GreenGrid', ['Trial', 'Pune'], 0, ''],
      ['Karan Gill', '+919876112244', 'karan@freightpro.in', 'FreightPro', ['VIP', 'Mumbai', 'Enterprise'], 0, ''],
      ['Divya Menon', '+919847334455', 'divya@keralacart.in', 'KeralaCart', ['Lead', 'Kochi'], 0, ''],
      ['Aditya Bansal', '+919811556688', 'aditya@b2bmart.in', 'B2BMart', ['SaaS', 'Delhi'], 0, ''],
      ['Riya Chatterjee', '+919830223344', 'riya@bengaltech.in', 'BengalTech', ['Trial', 'Kolkata'], 0, ''],
      ['Nikhil Saxena', '+919899887766', 'nikhil@optima.io', 'Optima', ['Lead', 'Noida'], 0, ''],
      ['Tanvi Joshi', '+919820778899', 'tanvi@zestpay.in', 'ZestPay', ['VIP', 'Mumbai', 'SaaS'], 0, ''],
      ['Rahul Khanna', '+919811009988', 'rahul@legacy.in', 'Legacy Co', ['Lead', 'Delhi'], 1, 'Replied STOP via WhatsApp'],
      ['Ishita Bose', '+919831990011', 'ishita@artify.in', 'Artify', ['Trial', 'Kolkata'], 1, 'Manual unsubscribe request']
    ];
    const ins = db.prepare(`
      INSERT INTO contacts (name, phone, email, company, tags_json, opted_out, opt_out_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of sampleContacts) {
      ins.run(row[0], row[1], row[2], row[3], JSON.stringify(row[4]), row[5], row[6]);
    }
  }

  const segCount = db.prepare('SELECT COUNT(*) as c FROM segments').get().c;
  if (segCount === 0) {
    const ins = db.prepare('INSERT INTO segments (name, description, filter_tag, exclude_opted_out) VALUES (?, ?, ?, ?)');
    ins.run('All Opted-In Contacts', 'Every active contact who has not opted out', '', 1);
    ins.run('VIP Customers', 'High-value VIP accounts eligible for priority offers', 'VIP', 1);
    ins.run('Enterprise Accounts', 'Enterprise tier decision makers', 'Enterprise', 1);
    ins.run('Trial Users', 'Active product trial leads for onboarding nudges', 'Trial', 1);
    ins.run('Mumbai & Delhi Leads', 'Active leads across major metros', 'Lead', 1);
  }

  const ruleCount = db.prepare('SELECT COUNT(*) as c FROM followup_rules').get().c;
  if (ruleCount === 0) {
    const ins = db.prepare(`
      INSERT INTO followup_rules (name, trigger_type, delay_seconds, keyword, followup_template_id, active, triggered_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run('Unread Nudge (12s Demo)', 'NO_READ', 12, '', 3, 1, 3);
    ins.run('Sales Callback on "Talk to Sales"', 'KEYWORD_REPLY', 2, 'sales', 2, 1, 2);
  }

  const campCount = db.prepare('SELECT COUNT(*) as c FROM campaigns').get().c;
  if (campCount === 0) {
    const insCamp = db.prepare(`
      INSERT INTO campaigns (name, template_id, segment_tag, variable_map_json, status, rate_limit_per_sec, scheduled_at, started_at, completed_at, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count, skipped_count, followup_rule_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    const isoAgo = (mins) => new Date(now - mins * 60000).toISOString();
    const c1 = insCamp.run(
      'Q4 VIP Festive Promo',
      1,
      'VIP',
      JSON.stringify({ '1': 'name', '2': '25%', '3': 'Enterprise' }),
      'COMPLETED',
      15,
      null,
      isoAgo(120),
      isoAgo(115),
      6, 6, 5, 4, 2, 1, 0, 1
    );
    const c2 = insCamp.run(
      'SaaS Onboarding Webinar',
      2,
      'Trial',
      JSON.stringify({ '1': 'name', '2': 'WhatsApp Cloud API', '3': '4:00 PM IST' }),
      'COMPLETED',
      10,
      null,
      isoAgo(1440),
      isoAgo(1380),
      5, 4, 4, 3, 1, 0, 1, 2
    );

    const insMsg = db.prepare(`
      INSERT INTO campaign_messages (campaign_id, contact_id, phone, contact_name, wamid, status, attempts, error_code, error_message, request_payload, response_payload, sent_at, delivered_at, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '-118 minutes'), datetime('now', '-117 minutes'), ?)
    `);
    const vipContacts = db.prepare("SELECT * FROM contacts WHERE tags_json LIKE '%VIP%' LIMIT 6").all();
    const statuses = ['READ', 'READ', 'READ', 'READ', 'DELIVERED', 'FAILED'];
    vipContacts.forEach((ct, idx) => {
      const st = statuses[idx] || 'DELIVERED';
      const wamid = `wamid.HBgM${Buffer.from(ct.phone).toString('base64').slice(0, 14)}${idx}`;
      const errCode = st === 'FAILED' ? '131026' : '';
      const errMsg = st === 'FAILED' ? 'Message undeliverable: Recipient phone number is not registered on WhatsApp.' : '';
      const reqP = JSON.stringify({
        messaging_product: 'whatsapp',
        to: ct.phone,
        type: 'template',
        template: { name: 'diwali_flash_sale', language: { code: 'en_US' }, components: [{ type: 'body', parameters: [{ type: 'text', text: ct.name }, { type: 'text', text: '25%' }, { type: 'text', text: 'Enterprise' }] }] }
      });
      const resP = st === 'FAILED'
        ? JSON.stringify({ error: { message: errMsg, type: 'OAuthException', code: 131026 } })
        : JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: ct.phone, wa_id: ct.phone.replace('+', '') }], messages: [{ id: wamid }] });
      insMsg.run(c1.lastInsertRowid, ct.id, ct.phone, ct.name, wamid, st, 1, errCode, errMsg, reqP, resP, st === 'READ' ? new Date().toISOString() : null);
    });

    const trialContacts = db.prepare("SELECT * FROM contacts WHERE tags_json LIKE '%Trial%' LIMIT 5").all();
    trialContacts.forEach((ct, idx) => {
      const st = ct.opted_out ? 'SKIPPED' : idx < 3 ? 'READ' : 'DELIVERED';
      const wamid = ct.opted_out ? '' : `wamid.HBgMTRIAL${idx}XYZ`;
      insMsg.run(
        c2.lastInsertRowid,
        ct.id,
        ct.phone,
        ct.name,
        wamid,
        st,
        ct.opted_out ? 0 : 1,
        ct.opted_out ? 'OPT_OUT' : '',
        ct.opted_out ? 'Suppressed: Contact opted out previously' : '',
        '{}',
        '{}',
        st === 'READ' ? new Date().toISOString() : null
      );
    });

    const insWh = db.prepare('INSERT INTO webhook_events (direction, event_type, wamid, phone, status, payload_json) VALUES (?, ?, ?, ?, ?, ?)');
    insWh.run('INBOUND', 'statuses', 'wamid.HBgMKzkxOTgyMDExMjIzMw0', '+919820112233', 'read', JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: '109482736451920', changes: [{ field: 'messages', value: { statuses: [{ id: 'wamid.HBgMKzkxOTgyMDExMjIzMw0', status: 'read', timestamp: String(Math.floor(Date.now() / 1000) - 3600), recipient_id: '919820112233' }] } }] }]
    }));
    insWh.run('INBOUND', 'messages', 'wamid.HBgMKzkxOTgxMTAwOTk4OA1', '+919811009988', 'opt_out', JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: '109482736451920', changes: [{ field: 'messages', value: { messages: [{ from: '919811009988', type: 'text', text: { body: 'STOP' } }] } }] }]
    }));
  }
}

export function getSettingsMap() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
