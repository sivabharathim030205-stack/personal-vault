export type DetectedDocumentType = 'aadhaar' | 'pan' | 'certificate' | 'general';

export interface ExtractedField {
  id: string;
  key: string;
  label: string;
  value: string;
  verified: boolean;
  confidence: 'high' | 'medium' | 'review';
  note?: string;
}

export interface SmartExtractionResult {
  detectedType: DetectedDocumentType;
  fields: ExtractedField[];
}

// Verhoeff algorithm tables used by UIDAI for 12-digit Aadhaar checksum verification
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function isValidVerhoeff(digits: string): boolean {
  if (!/^[2-9]\d{11}$/.test(digits)) {
    return false;
  }
  let c = 0;
  const reversed = digits.split('').reverse();
  for (let i = 0; i < reversed.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(reversed[i])]];
  }
  return c === 0;
}

const VALID_PAN_FOURTH = new Set(['P', 'C', 'H', 'F', 'A', 'T', 'B', 'L', 'J', 'G']);

export function isValidPanFormat(pan: string): boolean {
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    return false;
  }
  return VALID_PAN_FOURTH.has(pan[3]);
}

function formatAadhaar(digits: string): string {
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)}`;
}

function cleanLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function isPlausiblePersonName(candidate: string): boolean {
  const cleaned = candidate.replace(/[^A-Za-z.\s']/g, '').trim();
  if (cleaned.length < 3 || cleaned.length > 60) return false;
  const words = cleaned.split(/\s+/);
  if (words.length > 5) return false;
  const banned =
    /\b(government|india|income|tax|department|unique|identification|authority|permanent|account|number|card|aadhaar|father|mother|husband|date|birth|male|female|year|address|dob|yob|certificate|university|board|marks|statement|grade|result|issue|valid|signature|holder)\b/i;
  if (banned.test(cleaned)) return false;
  return /^[A-Za-z][A-Za-z.\s']+$/.test(cleaned);
}

function normalizeDateText(raw: string): string {
  return raw.replace(/\s+/g, '').replace(/\./g, '/').replace(/-/g, '/');
}

function isValidCalendarDate(raw: string): boolean {
  const normalized = normalizeDateText(raw);
  const dmy = normalized.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100;
  }
  const ymd = normalized.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100;
  }
  return true;
}

export function extractSmartInformation(rawText: string): SmartExtractionResult {
  const text = rawText.replace(/\r\n/g, '\n');
  const lines = text.split('\n').map(cleanLine).filter(Boolean);
  const lower = text.toLowerCase();

  const hasAadhaarContext =
    /\b(aadhaar|aadhar|uidai|unique identification|enrolment|enrollment|mera aadhaar|government of india|yob|year of birth)\b/i.test(
      lower
    );
  const hasPanContext =
    /\b(permanent account number|income tax department|govt\.?\s*of\s*india|\bpan\b|father'?s name)\b/i.test(
      lower
    );
  const hasCertificateContext =
    /\b(certificate|mark\s*sheet|marksheet|university|board of|secondary|bachelor|master|degree|transcript|roll\s*no|examination|grade|cgpa)\b/i.test(
      lower
    );

  const fields: ExtractedField[] = [];
  const seen = new Set<string>();

  const pushField = (
    key: string,
    label: string,
    value: string,
    verified: boolean,
    confidence: 'high' | 'medium' | 'review',
    note?: string
  ) => {
    const cleanVal = value.trim();
    if (!cleanVal) return;
    const dedupeKey = `${key}::${cleanVal.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    fields.push({
      id: `${key}-${fields.length + 1}`,
      key,
      label,
      value: cleanVal,
      verified,
      confidence,
      ...(note ? { note } : {}),
    });
  };

  // 1. PAN Number Detection
  const panCandidates = text.toUpperCase().match(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g) ?? [];
  let foundPan = false;
  for (const pan of panCandidates) {
    if (isValidPanFormat(pan)) {
      foundPan = true;
      pushField(
        'pan_number',
        'PAN Number',
        pan,
        true,
        'high',
        'Valid 10-character PAN format'
      );
    } else if (hasPanContext) {
      foundPan = true;
      pushField(
        'pan_number',
        'PAN Number',
        pan,
        false,
        'review',
        'Matches PAN pattern; verify holder type character'
      );
    }
  }

  // 2. Aadhaar Number Detection (strictly avoid treating arbitrary 12-digit numbers as Aadhaar)
  let foundAadhaar = false;
  const aadhaarPattern = /(?<!\d)([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/g;
  let match: RegExpExecArray | null;
  while ((match = aadhaarPattern.exec(text)) !== null) {
    const rawMatch = match[1];
    const digits = rawMatch.replace(/\D/g, '');
    if (digits.length !== 12) continue;

    // Inspect surrounding 40 characters to exclude phone/VID/order/invoice numbers
    const start = Math.max(0, match.index - 32);
    const end = Math.min(text.length, match.index + rawMatch.length + 16);
    const surrounding = text.slice(start, end);
    if (/(?:\+91|phone|mobile|tel|vid|virtual\s*id|order|invoice|account|ref)/i.test(surrounding)) {
      continue;
    }

    const verhoeffOk = isValidVerhoeff(digits);
    if (verhoeffOk) {
      foundAadhaar = true;
      pushField(
        'aadhaar_number',
        'Aadhaar Number',
        formatAadhaar(digits),
        true,
        'high',
        'Verhoeff checksum verified'
      );
    } else if (hasAadhaarContext) {
      foundAadhaar = true;
      pushField(
        'aadhaar_number',
        'Aadhaar Number',
        formatAadhaar(digits),
        false,
        'review',
        'Checksum mismatch — review OCR digits'
      );
    }
  }

  // Masked Aadhaar support (e.g., XXXX XXXX 1234)
  if (!foundAadhaar && hasAadhaarContext) {
    const maskedMatch = text.match(/(?:[Xx*]{4}[\s-]?[Xx*]{4}[\s-]?\d{4})/);
    if (maskedMatch) {
      foundAadhaar = true;
      pushField(
        'aadhaar_number',
        'Aadhaar Number (Masked)',
        maskedMatch[0].toUpperCase().replace(/\s+/g, ' '),
        true,
        'medium',
        'Masked UIDAI format detected'
      );
    }
  }

  // 3. Date of Birth & General Dates
  let foundDob = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const dobInline = line.match(
      /(?:date\s*of\s*birth|d\.?o\.?b\.?|birth\s*date|जन्म\s*तिथि)[^0-9]{0,16}(\d{2}[\/\-.]\d{2}[\/\-.]\d{4}|\d{4}[\/\-.]\d{2}[\/\-.]\d{2})/i
    );
    if (dobInline && isValidCalendarDate(dobInline[1])) {
      foundDob = true;
      pushField('dob', 'Date of Birth', normalizeDateText(dobInline[1]), true, 'high');
      continue;
    }

    const yobMatch = line.match(/(?:year\s*of\s*birth|y\.?o\.?b\.?)[^0-9]{0,12}(\d{4})/i);
    if (yobMatch) {
      const yr = Number(yobMatch[1]);
      if (yr >= 1900 && yr <= 2026) {
        foundDob = true;
        pushField('dob', 'Year of Birth', yobMatch[1], true, 'medium');
        continue;
      }
    }

    if (/^(?:date\s*of\s*birth|d\.?o\.?b\.?)$/i.test(line) && lines[i + 1]) {
      const nextDate = lines[i + 1].match(/\b(\d{2}[\/\-.]\d{2}[\/\-.]\d{4})\b/);
      if (nextDate && isValidCalendarDate(nextDate[1])) {
        foundDob = true;
        pushField('dob', 'Date of Birth', normalizeDateText(nextDate[1]), true, 'high');
      }
    }
  }

  // Fallback DOB on PAN/Aadhaar if standalone date appears
  if (!foundDob && (foundPan || foundAadhaar || hasPanContext || hasAadhaarContext)) {
    const firstDate = text.match(/\b(\d{2}[\/\-]\d{2}[\/\-](?:19|20)\d{2})\b/);
    if (firstDate && isValidCalendarDate(firstDate[1])) {
      foundDob = true;
      pushField(
        'dob',
        'Date of Birth',
        normalizeDateText(firstDate[1]),
        false,
        'medium',
        'Inferred from document date'
      );
    }
  }

  // 4. Father's Name (PAN / Certificates)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fatherInline = line.match(
      /(?:father'?s?\s*name|s\/o|d\/o|w\/o|पिता\s*का\s*नाम)\s*[:\-]?\s*(.+)$/i
    );
    if (fatherInline) {
      const candidate = fatherInline[1].replace(/^[:\-\s]+/, '').trim();
      if (isPlausiblePersonName(candidate)) {
        pushField('father_name', "Father's Name", candidate, true, 'high');
        continue;
      }
    }
    if (/father'?s?\s*name/i.test(line) && lines[i + 1] && isPlausiblePersonName(lines[i + 1])) {
      pushField('father_name', "Father's Name", lines[i + 1], true, 'high');
    }
  }

  // 5. Person Name
  let foundName = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/father'?s?\s*name/i.test(line)) continue;

    const nameInline = line.match(
      /(?:^|\b)(?:candidate\s*name|student\s*name|holder\s*name|full\s*name|name|issued\s*to)\s*[:\-]\s*(.+)$/i
    );
    if (nameInline) {
      const candidate = nameInline[1].trim();
      if (isPlausiblePersonName(candidate)) {
        foundName = true;
        pushField('name', 'Name', candidate, true, 'high');
        break;
      }
    }

    if (/^(?:name|candidate\s*name|student\s*name|नाम\s*\/?\s*name)$/i.test(line) && lines[i + 1]) {
      if (isPlausiblePersonName(lines[i + 1])) {
        foundName = true;
        pushField('name', 'Name', lines[i + 1], true, 'high');
        break;
      }
    }
  }

  // Heuristic for Aadhaar/PAN layouts where Name appears right above DOB or Father's Name without a label
  if (!foundName && (foundAadhaar || foundPan || hasAadhaarContext || hasPanContext)) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (
        isPlausiblePersonName(line) &&
        !/^(?:male|female|transgender|india)$/i.test(line)
      ) {
        const nextTwo = `${lines[i + 1] ?? ''} ${lines[i + 2] ?? ''}`;
        if (/dob|birth|yob|father|male|female|\d{2}\/\d{2}\/\d{4}/i.test(nextTwo)) {
          foundName = true;
          pushField('name', 'Name', line, false, 'medium', 'Detected above date/gender line');
          break;
        }
      }
    }
  }

  // 6. Other Identification / Certificate / Document Numbers
  const idPatterns: Array<{ regex: RegExp; key: string; label: string }> = [
    {
      regex: /(?:roll\s*(?:no|number)|seat\s*(?:no|number))\s*[:\-#]?\s*([A-Z0-9\-\/]{4,24})/gi,
      key: 'roll_number',
      label: 'Roll Number',
    },
    {
      regex: /(?:registration\s*(?:no|number)|reg\.?\s*no\.?|prn)\s*[:\-#]?\s*([A-Z0-9\-\/]{4,28})/gi,
      key: 'registration_number',
      label: 'Registration Number',
    },
    {
      regex: /(?:certificate\s*(?:no|number)|cert\.?\s*no\.?|serial\s*no\.?)\s*[:\-#]?\s*([A-Z0-9\-\/]{4,28})/gi,
      key: 'certificate_number',
      label: 'Certificate Number',
    },
    {
      regex: /(?:passport\s*(?:no|number))\s*[:\-#]?\s*([A-Z][0-9]{7})\b/gi,
      key: 'passport_number',
      label: 'Passport Number',
    },
    {
      regex: /(?:voter\s*id|epic\s*(?:no|number)?)\s*[:\-#]?\s*([A-Z]{3}[0-9]{7})\b/gi,
      key: 'voter_id',
      label: 'Voter ID',
    },
    {
      regex: /(?:driving\s*licen[cs]e|dl\s*no\.?)\s*[:\-#]?\s*([A-Z]{2}[0-9]{2}[\s-]?[0-9]{4,11})/gi,
      key: 'driving_license',
      label: 'Driving Licence',
    },
    {
      regex: /(?:invoice\s*(?:no|number)|receipt\s*(?:no|number)|reference\s*(?:no|number)|id\s*(?:no|number))\s*[:\-#]?\s*([A-Z0-9\-\/]{4,28})/gi,
      key: 'reference_number',
      label: 'Reference / ID Number',
    },
  ];

  for (const pat of idPatterns) {
    let idMatch: RegExpExecArray | null;
    while ((idMatch = pat.regex.exec(text)) !== null) {
      pushField(pat.key, pat.label, idMatch[1].trim(), true, 'medium');
    }
  }

  // 7. Additional Dates (Issue Date / General Dates)
  const genericDateRegex = /\b(\d{2}[\/\-]\d{2}[\/\-](?:19|20)\d{2}|(?:19|20)\d{2}[\/\-]\d{2}[\/\-]\d{2})\b/g;
  let dMatch: RegExpExecArray | null;
  let extraDates = 0;
  while ((dMatch = genericDateRegex.exec(text)) !== null && extraDates < 3) {
    const formatted = normalizeDateText(dMatch[1]);
    if (!isValidCalendarDate(formatted)) continue;
    if (!seen.has(`dob::${formatted.toLowerCase()}`)) {
      pushField('date', 'Document Date', formatted, true, 'medium');
      extraDates++;
    }
  }

  let detectedType: DetectedDocumentType = 'general';
  if (foundAadhaar || hasAadhaarContext) {
    detectedType = 'aadhaar';
  } else if (foundPan || hasPanContext) {
    detectedType = 'pan';
  } else if (hasCertificateContext) {
    detectedType = 'certificate';
  }

  return {
    detectedType,
    fields,
  };
}
