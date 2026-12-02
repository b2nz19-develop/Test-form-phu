/**
 * PHUMINA — Project Expense Sync (Google Apps Script)
 * ------------------------------------------------------------
 * อ่านอีเมลแจ้งผลการโอนเงินจาก K BIZ (ธ.กสิกรไทย) → บันทึกลง Google Sheet
 * แยกรหัสโครงการจาก "บันทึกของท่าน / บันทึกช่วยจำ" (คำแรกของหมายเหตุ)
 * แจ้งเตือนทางอีเมลเมื่อค่าใช้จ่ายโครงการใกล้/เกินงบประมาณ
 * และเปิดเป็น Web App (JSON API) ให้ dashboard.html ดึงข้อมูล
 *
 * วิธีติดตั้ง: ดู apps-script/README.md
 */

const CONFIG = {
  // ว่างไว้ = ใช้ชีตที่ผูกกับสคริปต์นี้ / ใส่ ID = ใช้ชีตนั้น (กรณีสร้างสคริปต์แยกที่ script.new)
  SPREADSHEET_ID: '',
  // ค้นหาเฉพาะอีเมล "Result of ... (Success)" — ไม่นับ "Status ... (Approved)" เพื่อกันยอดซ้ำ
  GMAIL_QUERY: 'from:kbiz@kasikornbank.com subject:"Result of" subject:Success',
  BACKFILL_FROM: '2026/06/01',   // ดึงย้อนหลังตั้งแต่วันที่นี้ในการรันครั้งแรก
  WARN_PCT: 80,                  // แจ้งเตือนเมื่อใช้งบถึง % นี้ (แก้ได้ในชีต Settings)
  MAX_RUNTIME_MS: 270000,        // Apps Script จำกัด 6 นาที/รอบ
};

const SHEETS = {
  TX: 'Transactions',
  PROJECTS: 'Projects',
  TASKS: 'Tasks',
  SETTINGS: 'Settings',
};

const TX_HEADERS = ['ref', 'date', 'amount', 'fee', 'code', 'desc', 'note', 'payee', 'bank', 'type', 'override', 'messageId'];
const PROJECT_HEADERS = ['code', 'name', 'budget', 'aliases', 'start', 'end', 'status', 'kind'];

// โครงการเริ่มต้น (จากรหัสที่ใช้จริงในหมายเหตุ) — setup() ใส่ให้เมื่อชีต Projects ยังว่าง
// kind: 'โครงการ' หรือ 'ส่วนกลาง' (ค่าใช้จ่ายส่วนกลาง แยกจากโครงการ)
const DEFAULT_PROJECTS = [
  ['HQ', 'ค่าใช้จ่ายสำนักงาน', '', 'ส่วนกลาง'],
  ['Prettycash', 'เงินสดย่อย', 'PETTYCASH', 'ส่วนกลาง'],
  ['Dadi', '', '', 'โครงการ'],
  ['Groupclass', '', 'GC', 'โครงการ'],
  ['บ้านนัท', '', '', 'โครงการ'],
  ['BH', '', '', 'โครงการ'],
  ['คลอง2', '', '', 'โครงการ'],
  ['บ้านนนท์', '', 'บ้านนท์', 'โครงการ'],
  ['พี่ตั้ม', '', 'บ้านพี่ตั้ม', 'โครงการ'],
  ['Tho', '', 'TPO', 'โครงการ'],
  ['ชลนิเวศน์', '', '', 'โครงการ'],
  ['Sena', '', 'เสนา,SENAวัสดุงานบิ้ว', 'โครงการ'],
  ['พี่ยู', '', '', 'โครงการ'],
  ['Tum', '', '', 'โครงการ'],
  ['Amazon', '', '', 'โครงการ'],
  ['Max', '', 'MAXX', 'โครงการ'],
];
const TASK_HEADERS = ['id', 'project', 'name', 'start', 'end', 'progress', 'owner'];

/* ============================================================
 * Setup — รันครั้งเดียวหลังวางโค้ด
 * ============================================================ */
function setup() {
  const ss = ss_();
  ensureSheet_(ss, SHEETS.TX, TX_HEADERS);
  const pj = ensureSheet_(ss, SHEETS.PROJECTS, PROJECT_HEADERS);
  if (pj.getLastRow() < 2) {
    writeObjects_(pj, PROJECT_HEADERS, DEFAULT_PROJECTS.map(r => ({
      code: r[0], name: r[1], budget: '', aliases: r[2], start: '', end: '', status: 'กำลังดำเนินการ', kind: r[3],
    })));
  }
  ensureSheet_(ss, SHEETS.TASKS, TASK_HEADERS);
  const st = ensureSheet_(ss, SHEETS.SETTINGS, ['key', 'value']);
  if (st.getLastRow() < 2) {
    st.getRange(2, 1, 2, 2).setValues([
      ['warnPct', CONFIG.WARN_PCT],
      ['alertEmails', Session.getEffectiveUser().getEmail()],
    ]);
  }

  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('API_TOKEN')) {
    props.setProperty('API_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  }

  // ตั้ง trigger ให้ sync ทุกชั่วโมง
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncAndAlert')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncAndAlert').timeBased().everyHours(1).create();

  Logger.log('API_TOKEN = ' + props.getProperty('API_TOKEN'));
  Logger.log('ตั้งค่าเรียบร้อย — ต่อไปให้รัน syncAndAlert แล้ว Deploy เป็น Web app');
}

/** ใช้เมื่ออยากดึงอีเมลย้อนหลังใหม่ทั้งหมด (ไม่ลบข้อมูลเดิม, ref ซ้ำจะถูกข้าม) */
function resetSync() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('SYNC_SINCE');
  props.deleteProperty('SYNC_OFFSET');
}

/* ============================================================
 * Sync Gmail → Sheet
 * ============================================================ */
function syncAndAlert() {
  syncBankEmails();
  checkBudgets();
}

function syncBankEmails() {
  const t0 = Date.now();
  const ss = ss_();
  const sh = ensureSheet_(ss, SHEETS.TX, TX_HEADERS);
  const props = PropertiesService.getScriptProperties();

  const known = new Set();
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(r => known.add(String(r[0])));
  }

  const since = props.getProperty('SYNC_SINCE') || CONFIG.BACKFILL_FROM;
  const query = CONFIG.GMAIL_QUERY + ' after:' + since;
  let start = Number(props.getProperty('SYNC_OFFSET') || 0);
  const rows = [];
  let finished = false;

  while (Date.now() - t0 < CONFIG.MAX_RUNTIME_MS) {
    const threads = GmailApp.search(query, start, 50);
    if (!threads.length) { finished = true; break; }
    threads.forEach(th => {
      th.getMessages().forEach(m => {
        const subj = m.getSubject() || '';
        if (!/^(Fwd:\s*)?Result of .*\(Success\)/i.test(subj)) return;
        const tx = parseKbizEmail(m.getPlainBody(), subj);
        if (!tx || known.has(tx.ref)) return;
        known.add(tx.ref);
        rows.push([tx.ref, tx.date, tx.amount, tx.fee, tx.code, tx.desc, tx.note, tx.payee, tx.bank, tx.type, '', m.getId()]);
      });
    });
    start += threads.length;
  }

  if (rows.length) {
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, TX_HEADERS.length).setValues(rows);
  }

  if (finished) {
    // รอบถัดไปดึงเฉพาะ 3 วันล่าสุด (ซ้อนกันไว้กันพลาด ref ซ้ำจะถูกข้าม)
    const d = new Date(Date.now() - 3 * 86400000);
    props.setProperty('SYNC_SINCE', Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy/MM/dd'));
    props.deleteProperty('SYNC_OFFSET');
  } else {
    props.setProperty('SYNC_OFFSET', String(start)); // ยังไม่ครบ — รอบหน้าทำต่อ
  }
  props.setProperty('LAST_SYNC', new Date().toISOString());
  Logger.log('เพิ่มรายการใหม่ ' + rows.length + ' รายการ' + (finished ? '' : ' (ยังดึงย้อนหลังไม่ครบ จะทำต่อรอบหน้า)'));
  return rows.length;
}

/**
 * แยกข้อมูลจากเนื้ออีเมล K BIZ (รองรับ: โอน KBank, โอนต่างธนาคาร, พร้อมเพย์)
 * หมายเหตุ "25-PHU40 ค่าเหล็ก" → code = "25-PHU40", desc = "ค่าเหล็ก"
 */
function parseKbizEmail(body, subject) {
  const pick = (re) => { const m = body.match(re); return m ? m[1].trim() : ''; };
  const ref = pick(/(?:หมายเลขอ้างอิง|Reference Number)\s*:\s*(\S+)/);
  const amt = pick(/(?:จำนวนเงิน \(บาท\)|Amount \(THB\))\s*:\s*([\d,]+(?:\.\d+)?)/);
  if (!ref || !amt) return null;

  const dm = body.match(/(?:วันที่ทำรายการ|Transaction Date)\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  let date = '';
  if (dm) {
    let y = Number(dm[3]); if (y > 2400) y -= 543;
    date = y + '-' + pad2_(dm[2]) + '-' + pad2_(dm[1]) + 'T' + pad2_(dm[4]) + ':' + dm[5] + ':' + (dm[6] || '00') + '+07:00';
  }

  let note = pick(/(?:บันทึกของท่าน|บันทึกช่วยจำ)\s*:\s*(.*)/) || pick(/(?:Your Note|Note)\s*:\s*(.*)/);
  if (note === '-') note = '';
  const parts = note.split(/\s+/).filter(Boolean);
  const code = parts.length ? cleanCode_(parts[0]) : '';
  const desc = parts.slice(1).join(' ');

  const payee = pick(/(?:ชื่อเจ้าของบัญชีในฐานข้อมูล|ชื่อบัญชี|ชื่อผู้รับเงิน|เพื่อเข้าบัญชีบริษัท)\s*:\s*(.*)/) ||
                pick(/(?:Account Name from System|Account Name|Payee Name)\s*:\s*(.*)/);
  const isPP = /promptpay/i.test(subject);
  const bank = isPP ? 'พร้อมเพย์' : pick(/ธนาคารผู้รับโอน\s*:\s*(.*)/);

  return {
    ref, date,
    amount: Number(amt.replace(/,/g, '')),
    fee: Number((pick(/(?:ค่าธรรมเนียม \(บาท\)|Fee \(THB\))\s*:\s*([\d,]+(?:\.\d+)?)/) || '0').replace(/,/g, '')),
    code, desc, note, payee, bank,
    type: kbizType_(subject, isPP),
  };
}

function kbizType_(subject, isPP) {
  if (isPP) return 'PromptPay';
  if (/Bill Payment/i.test(subject)) return 'Bill Payment';
  if (/Own Account/i.test(subject)) return 'โอนบัญชีตัวเอง';   // ไม่นับเป็นรายจ่าย
  if (/Other Bank/i.test(subject)) return 'ต่างธนาคาร';
  return 'KBank';
}

/** ตัดสระ/วรรณยุกต์ที่พิมพ์เกินหน้าคำ (เช่น "็HQ") แล้วทำเป็นตัวพิมพ์ใหญ่ */
function cleanCode_(w) {
  return String(w).replace(/^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E\u200B-\u200D\uFEFF]+/, '').toUpperCase();
}

/* ============================================================
 * ซ่อมชีตเดิม "รายการ" — เติม Memo / Project / ผู้รับ / วันที่ ที่ว่างอยู่ จากอีเมลต้นฉบับ
 * (สคริปต์เดิมอ่าน "บันทึกช่วยจำ" ของการโอนต่างธนาคารไม่ได้)
 * รันซ้ำได้ ทำต่อจากที่ค้างไว้
 * ============================================================ */
function repairOldSheet() {
  const t0 = Date.now();
  const sh = ss_().getSheetByName('รายการ');
  if (!sh) throw new Error('ไม่พบชีต "รายการ"');
  const vals = sh.getDataRange().getValues();
  const head = vals[0].map(String);
  const col = (name) => head.findIndex(h => h.indexOf(name) === 0);
  const C = { date: col('วันที่ทำรายการ'), payee: col('ผู้รับ'), memo: col('Memo'), proj: col('Project'), detail: col('รายละเอียด'), ref: col('หมายเลขอ้างอิง') };
  if (C.ref < 0 || C.memo < 0) throw new Error('หัวคอลัมน์ไม่ตรงกับที่คาดไว้');
  let fixed = 0, left = 0;
  for (let i = 1; i < vals.length; i++) {
    const r = vals[i];
    const need = !String(r[C.memo]).trim() || (C.payee >= 0 && !String(r[C.payee]).trim()) || (C.date >= 0 && !String(r[C.date]).trim());
    if (!need || !r[C.ref]) continue;
    if (Date.now() - t0 > CONFIG.MAX_RUNTIME_MS) { left++; continue; }
    const th = GmailApp.search('from:kbiz@kasikornbank.com "' + r[C.ref] + '"', 0, 3);
    let tx = null;
    th.some(t => t.getMessages().some(m => { const x = parseKbizEmail(m.getPlainBody(), m.getSubject()); if (x && x.ref === String(r[C.ref])) { tx = x; return true; } return false; }));
    if (!tx) continue;
    const set = (c, v) => { if (c >= 0 && v && !String(r[c]).trim()) sh.getRange(i + 1, c + 1).setValue(v); };
    set(C.memo, tx.note || '-');
    set(C.proj, tx.code || '-');
    set(C.detail, tx.desc);
    set(C.payee, tx.payee);
    if (C.date >= 0 && !String(r[C.date]).trim() && tx.date) sh.getRange(i + 1, C.date + 1).setValue(tx.date.slice(8, 10) + '/' + tx.date.slice(5, 7) + '/' + tx.date.slice(0, 4) + ' ' + tx.date.slice(11, 19));
    fixed++;
  }
  Logger.log('ซ่อมแล้ว ' + fixed + ' แถว' + (left ? ' — เหลืออีก ' + left + ' แถว กด Run ซ้ำ' : ' — ครบแล้ว'));
}

/* ============================================================
 * แจ้งเตือนงบประมาณ
 * ============================================================ */
function checkBudgets() {
  const data = readAll_();
  const warnPct = Number(data.settings.warnPct || CONFIG.WARN_PCT);
  const emails = String(data.settings.alertEmails || Session.getEffectiveUser().getEmail());
  const props = PropertiesService.getScriptProperties();
  const spent = spentByProject_(data);
  const msgs = [];

  data.projects.forEach(p => {
    const budget = Number(p.budget) || 0;
    if (!budget || String(p.status) === 'ปิดโครงการ') return;
    const used = spent[p.code] || 0;
    const pct = used / budget * 100;
    const level = pct >= 100 ? 100 : pct >= warnPct ? warnPct : 0;
    const key = 'ALERT_' + p.code;
    const prev = props.getProperty(key) || '';
    const stamp = level + '@' + budget;           // เปลี่ยนงบ = เริ่มนับแจ้งเตือนใหม่
    if (level && prev !== stamp && !(prev.split('@')[1] == budget && Number(prev.split('@')[0]) >= level)) {
      msgs.push({ p, used, budget, pct, over: level === 100 });
      props.setProperty(key, stamp);
    } else if (!level && prev) {
      props.deleteProperty(key);
    }
  });

  if (!msgs.length) return;
  const fmt = n => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 0 });
  const lines = msgs.map(x =>
    (x.over ? '🔴 เกินงบ' : '🟠 ใกล้เกินงบ') + ' — ' + x.p.code + ' ' + (x.p.name || '') +
    '\n   ใช้ไป ' + fmt(x.used) + ' / งบ ' + fmt(x.budget) + ' บาท (' + x.pct.toFixed(1) + '%)' +
    (x.over ? '  เกิน ' + fmt(x.used - x.budget) + ' บาท' : '  เหลือ ' + fmt(x.budget - x.used) + ' บาท'));
  MailApp.sendEmail({
    to: emails,
    subject: '[PHUMINA] แจ้งเตือนงบประมาณโครงการ (' + msgs.length + ' โครงการ)',
    body: 'สรุปโครงการที่ใช้งบถึงเกณฑ์แจ้งเตือน (' + warnPct + '%)\n\n' + lines.join('\n\n') +
      '\n\nดูรายละเอียดได้ที่ Dashboard',
  });
}

function spentByProject_(data) {
  const alias = {};
  data.projects.forEach(p => {
    alias[String(p.code).toUpperCase()] = p.code;
    String(p.aliases || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
      .forEach(a => alias[a] = p.code);
  });
  const out = {};
  data.transactions.forEach(t => {
    if (t.type === 'โอนบัญชีตัวเอง') return;
    const raw = String(t.override || t.code || '').toUpperCase();
    const code = alias[raw] || raw;
    if (!code || code === '-') return;
    out[code] = (out[code] || 0) + Number(t.amount || 0) + Number(t.fee || 0);
  });
  return out;
}

/* ============================================================
 * Web App API (ใช้กับ dashboard.html)
 * GET  ?token=xxx                       → ข้อมูลทั้งหมด
 * POST {token, action, data}            → saveProjects | saveTasks | saveSettings | setOverride | sync
 * ============================================================ */
function doGet(e) {
  // ไม่มี token = เปิดหน้า Dashboard (ไฟล์ Dashboard.html ในโปรเจกต์ Apps Script นี้)
  if (!e || !e.parameter || !e.parameter.token) {
    return HtmlService.createHtmlOutputFromFile('Dashboard')
      .setTitle('PHUMINA Expense')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
  }
  if (!authOk_(e.parameter.token)) return json_({ ok: false, error: 'unauthorized' });
  return json_(Object.assign({ ok: true }, readAll_()));
}

/* ---- เรียกจากหน้า Dashboard ที่เปิดผ่าน Apps Script (google.script.run) — ไม่ต้องใช้ token ---- */
function apiGetData() {
  return Object.assign({ ok: true }, readAll_());
}
function apiAction(action, data) {
  handleAction_(action, data);
  return Object.assign({ ok: true }, readAll_());
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad json' }); }
  if (!authOk_(req.token)) return json_({ ok: false, error: 'unauthorized' });
  try { handleAction_(req.action, req.data); } catch (err) { return json_({ ok: false, error: String(err.message || err) }); }
  return json_(Object.assign({ ok: true }, readAll_()));
}

function handleAction_(action, data) {
  const req = { action: action, data: data };
  const ss = ss_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    switch (req.action) {
      case 'saveProjects':
        writeObjects_(ensureSheet_(ss, SHEETS.PROJECTS, PROJECT_HEADERS), PROJECT_HEADERS, req.data || []);
        break;
      case 'saveTasks':
        writeObjects_(ensureSheet_(ss, SHEETS.TASKS, TASK_HEADERS), TASK_HEADERS, req.data || []);
        break;
      case 'saveSettings': {
        const st = ensureSheet_(ss, SHEETS.SETTINGS, ['key', 'value']);
        const cur = readSettings_(st);
        Object.assign(cur, req.data || {});
        writeObjects_(st, ['key', 'value'], Object.keys(cur).map(k => ({ key: k, value: cur[k] })));
        break;
      }
      case 'setOverride': {
        const sh = ensureSheet_(ss, SHEETS.TX, TX_HEADERS);
        const refs = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues();
        const col = TX_HEADERS.indexOf('override') + 1;
        (req.data || []).forEach(o => {
          const i = refs.findIndex(r => String(r[0]) === String(o.ref));
          if (i >= 0) sh.getRange(i + 2, col).setValue(o.project || '');
        });
        break;
      }
      case 'sync':
        syncAndAlert();
        break;
      default:
        throw new Error('unknown action');
    }
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * Helpers
 * ============================================================ */
function readAll_() {
  const ss = ss_();
  const props = PropertiesService.getScriptProperties();
  return {
    transactions: readObjects_(ensureSheet_(ss, SHEETS.TX, TX_HEADERS)),
    projects: readObjects_(ensureSheet_(ss, SHEETS.PROJECTS, PROJECT_HEADERS)),
    tasks: readObjects_(ensureSheet_(ss, SHEETS.TASKS, TASK_HEADERS)),
    settings: readSettings_(ensureSheet_(ss, SHEETS.SETTINGS, ['key', 'value'])),
    lastSync: props.getProperty('LAST_SYNC') || '',
  };
}

function readSettings_(sh) {
  const out = {};
  readObjects_(sh).forEach(r => { if (r.key) out[r.key] = r.value; });
  return out;
}

function readObjects_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const vals = sh.getRange(1, 1, last, sh.getLastColumn()).getValues();
  const head = vals.shift();
  return vals.filter(r => r.some(c => c !== '')).map(r => {
    const o = {};
    head.forEach((h, i) => {
      let v = r[i];
      if (v instanceof Date) v = Utilities.formatDate(v, 'Asia/Bangkok', h === 'date' ? "yyyy-MM-dd'T'HH:mm:ss'+07:00'" : 'yyyy-MM-dd');
      o[h] = v;
    });
    return o;
  });
}

function writeObjects_(sh, headers, objs) {
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  if (!objs.length) return;
  const rows = objs.map(o => headers.map(h => (o[h] === undefined || o[h] === null) ? '' : o[h]));
  sh.getRange(2, 1, rows.length, headers.length).setValues(rows);
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    // คอลัมน์รหัสเก็บเป็นข้อความ กัน Sheets แปลง "1-2" เป็นวันที่
    if (name === SHEETS.TX) ['A:A', 'E:E', 'K:K'].forEach(a => sh.getRange(a).setNumberFormat('@'));
    if (name === SHEETS.PROJECTS || name === SHEETS.TASKS) sh.getRange('A:B').setNumberFormat('@');
  }
  return sh;
}

function authOk_(token) {
  const t = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  return !!t && token === t;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function pad2_(n) { return String(n).padStart(2, '0'); }

function ss_() {
  const id = String(CONFIG.SPREADSHEET_ID || '').trim();
  const ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActive();
  if (!ss) throw new Error('ไม่พบ Google Sheet — ใส่ ID ของชีตที่บรรทัด SPREADSHEET_ID ด้านบนของ Code.gs (ส่วนระหว่าง /d/ กับ /edit ใน URL ของชีต) แล้วกดบันทึกก่อน Run');
  return ss;
}
