import zlib from 'node:zlib';

/**
 * Normalize phone number toward E.164 format (+countrycode + digits).
 */
export function normalizePhone(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const hasPlus = str.startsWith('+');
  const digits = str.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return '';
  if (hasPlus) return `+${digits}`;
  // Default 10-digit numbers to +91 for demo convenience if no country code
  if (digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

/**
 * Parse RFC-4180 CSV text into array of objects using the header row.
 */
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell !== ''));
  if (nonEmpty.length < 2) return [];
  const headers = nonEmpty[0].map((h) => h.toLowerCase().trim());
  return nonEmpty.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = r[idx] ?? '';
    });
    return obj;
  });
}

/**
 * Extract ZIP entries from an .xlsx Buffer using End-of-Central-Directory / Central Directory.
 */
function unzipEntries(buf) {
  const entries = {};
  // Locate EOCD signature 0x06054b50 from end
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('Invalid XLSX/ZIP archive');

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const fileName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries[fileName] = compData;
    } else if (method === 8) {
      entries[fileName] = zlib.inflateRawSync(compData);
    }
  }
  return entries;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function colRefToIndex(ref) {
  const letters = ref.replace(/\d+/g, '');
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Parse a basic .xlsx Excel workbook (sheet1) into an array of row objects.
 */
export function parseXLSX(buffer) {
  const entries = unzipEntries(buffer);
  const sharedStrings = [];

  if (entries['xl/sharedStrings.xml']) {
    const ssXml = entries['xl/sharedStrings.xml'].toString('utf8');
    const siMatches = ssXml.match(/<si>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
      sharedStrings.push(tMatches.join(''));
    }
  }

  const sheetBuf = entries['xl/worksheets/sheet1.xml'];
  if (!sheetBuf) throw new Error('No worksheet found in XLSX');
  const sheetXml = sheetBuf.toString('utf8');

  const rows = [];
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  for (const rowXml of rowMatches) {
    const rowArr = [];
    const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>|<c\b[^>]*\/>/g) || [];
    for (const cellXml of cellMatches) {
      const refMatch = cellXml.match(/r="([A-Z]+\d+)"/);
      const typeMatch = cellXml.match(/t="([^"]+)"/);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowArr.length;
      const type = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (type === 'inlineStr') {
        const isMatch = cellXml.match(/<t[^>]*>([\s\S]*?)<\/t>/);
        val = isMatch ? decodeXmlEntities(isMatch[1]) : '';
      } else {
        const vMatch = cellXml.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) {
          val = vMatch[1];
          if (type === 's') {
            val = sharedStrings[Number(val)] ?? '';
          }
        }
      }
      rowArr[colIdx] = String(val).trim();
    }
    if (rowArr.some((c) => c && c !== '')) rows.push(rowArr);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => (h || '').toLowerCase().trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = r[idx] ?? '';
    });
    return obj;
  });
}
