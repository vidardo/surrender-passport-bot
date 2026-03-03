const Tesseract = require('tesseract.js');
const path = require('path');
const fs = require('fs');

// Common OCR artifacts and non-name words to filter out
const OCR_ARTIFACTS = new Set([
  'RARE', 'TYPE', 'PAGE', 'FILE', 'SCAN', 'COPY', 'DATE', 'MALE', 'FEMALE',
  'INDIA', 'INDIAN', 'REPUBLIC', 'PASSPORT', 'SURNAME', 'GIVEN', 'NAME',
  'NAMES', 'NATIONALITY', 'SEX', 'PLACE', 'BIRTH', 'ISSUE', 'EXPIRY',
  'AUTHORITY', 'HOLDER', 'SIGNATURE', 'CODE', 'COUNTRY', 'MRZ', 'THE',
  'AND', 'FOR', 'THIS', 'THAT', 'WITH', 'FROM', 'ARE', 'WAS', 'HAS',
  'HAVE', 'NOT', 'BUT', 'ALL', 'CAN', 'HER', 'HIS', 'ONE', 'OUR',
  'OUT', 'YOU', 'ITS', 'LET', 'SAY', 'SHE', 'TOO', 'USE',
  'REPUBLIC', 'GOVERNMENT', 'MINISTRY', 'EXTERNAL', 'AFFAIRS',
  'VALID', 'UNTIL', 'DOCUMENT', 'NUMBER', 'PERSONAL', 'DETAILS',
  'ADDRESS', 'FATHER', 'MOTHER', 'SPOUSE', 'HUSBAND', 'WIFE',
  'SON', 'DAUGHTER', 'MINOR', 'MAJOR', 'OLD', 'NEW', 'PIN',
  'STATE', 'CITY', 'TOWN', 'VILLAGE', 'DISTRICT', 'PROVINCE',
  'PHOTO', 'IMAGE', 'PRINT', 'DIGITAL', 'ELECTRONIC', 'CHIP',
  'CONSULATE', 'EMBASSY', 'GENERAL', 'OFFICE', 'REGIONAL',
  'PUNJABI', 'HINDI', 'ENGLISH', 'LANGUAGE', 'SCRIPT',
  'FARE', 'CARE', 'BARE', 'DARE', 'HARE', 'MARE', 'WARE',
  'NOTE', 'TEXT', 'LINE', 'WORD', 'FORM', 'DATA', 'INFO',
  'ALSO', 'ONLY', 'JUST', 'MORE', 'LESS', 'VERY', 'MUCH',
  'OVER', 'UNDER', 'NEAR', 'NEXT', 'LAST', 'FIRST', 'SECOND',
  'CLASS', 'RANK', 'GRADE', 'LEVEL', 'TIER', 'ZONE',
  'TYPE', 'KIND', 'SORT', 'MODE', 'STYLE', 'MAKE', 'MODEL',
  'YEAR', 'MONTH', 'WEEK', 'HOUR', 'MINUTE', 'DAY',
  'SECTION', 'PART', 'ITEM', 'ENTRY', 'RECORD', 'FIELD'
]);

// Common Indian first names and surname patterns (for validation)
const INDIAN_NAME_PATTERN = /^[A-Z][A-Z]+$/;

/**
 * Check if a word looks like a real name (not an OCR artifact)
 */
function isLikelyName(word) {
  if (!word || word.length < 2) return false;
  if (word.length > 20) return false; // Too long, probably garbage
  if (OCR_ARTIFACTS.has(word.toUpperCase())) return false;
  if (/\d/.test(word)) return false; // Contains numbers
  if (!/^[A-Za-z]+$/.test(word)) return false; // Contains non-letter chars
  return true;
}

/**
 * Clean a name string by removing OCR artifacts
 */
function cleanName(name) {
  if (!name) return '';
  return name
    .split(/\s+/)
    .filter(w => isLikelyName(w))
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
    .trim();
}

/**
 * Extract passport data from an image or PDF
 */
async function extractPassportData(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  console.log('[OCR] Elaborazione:', filePath, '(formato:', ext, ')');

  let text = '';

  if (ext === '.pdf') {
    // First try text extraction from PDF
    text = await extractTextFromPDF(filePath);
    console.log('[OCR] Testo estratto dal PDF:\n', text);

    // If PDF is scanned (no text), render it as image and OCR
    if (!text || text.trim().length < 10) {
      console.log('[OCR] PDF scannerizzato, converto in immagine con Puppeteer...');
      text = await ocrPdfWithPuppeteer(filePath);
      console.log('[OCR] Testo OCR dal PDF renderizzato:\n', text);
    }
  } else {
    // Run OCR on image
    const { data } = await Tesseract.recognize(filePath, 'eng', {
      logger: m => {
        if (m.status === 'recognizing text') {
          console.log(`[OCR] Progresso: ${Math.round(m.progress * 100)}%`);
        }
      }
    });
    text = data.text;
    console.log('[OCR] Testo riconosciuto:\n', text);
  }

  if (!text || text.trim().length < 5) {
    return {
      name: '', dob: '', passport: '', arn: '', email: '', phone: '',
      source: ext === '.pdf' ? 'PDF-vuoto' : 'OCR-vuoto',
      warning: 'Testo non leggibile. Inserisci i dati manualmente.'
    };
  }

  // Try to parse MRZ first
  const mrzData = parseMRZ(text);
  if (mrzData) {
    // Clean the name from MRZ too
    mrzData.name = cleanName(mrzData.name);
    console.log('[OCR] MRZ trovata:', mrzData);
    return mrzData;
  }

  // Fallback: extract from visible text
  const visibleData = parseVisibleText(text);
  console.log('[OCR] Dati estratti dal testo:', visibleData);
  return visibleData;
}

/**
 * Extract text from PDF using pdf-parse
 */
async function extractTextFromPDF(filePath) {
  const pdfParse = require('pdf-parse');
  const dataBuffer = fs.readFileSync(filePath);
  const data = await pdfParse(dataBuffer);
  return data.text || '';
}

/**
 * Render PDF as image using Puppeteer, then OCR the image
 */
async function ocrPdfWithPuppeteer(filePath) {
  const puppeteer = require('puppeteer');
  const absPath = path.resolve(filePath).replace(/\\/g, '/');
  const fileUrl = 'file:///' + absPath;
  const screenshotPath = filePath + '.png';

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 1600 });

    // Open the PDF in Chrome's built-in PDF viewer
    await page.goto(fileUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    await new Promise(r => setTimeout(r, 2000)); // Wait for PDF to render

    // Screenshot the rendered PDF
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log('[OCR] Screenshot PDF salvato:', screenshotPath);

    // OCR the screenshot
    const { data } = await Tesseract.recognize(screenshotPath, 'eng', {
      logger: m => {
        if (m.status === 'recognizing text') {
          console.log(`[OCR] PDF OCR progresso: ${Math.round(m.progress * 100)}%`);
        }
      }
    });

    // Clean up screenshot
    try { fs.unlinkSync(screenshotPath); } catch {}

    return data.text || '';
  } catch (err) {
    console.error('[OCR] Errore Puppeteer PDF:', err.message);
    try { fs.unlinkSync(screenshotPath); } catch {}
    return '';
  } finally {
    if (browser) await browser.close();
  }
}

/**
 * Parse MRZ (Machine Readable Zone) from OCR text
 * MRZ format for passports (2 lines of 44 chars each):
 * Line 1: P<UTOCOGNOME<<NOME<NOME<<<<<<<<<<<<<<<<<<
 * Line 2: PASSPORTN#XNAZCOMPLEANNO?SCADENZA?CHECK<<<
 */
function parseMRZ(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 30);

  // Look for MRZ pattern: lines starting with P< or P>
  let mrzLine1 = null;
  let mrzLine2 = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s/g, '');
    if (line.match(/^P[<>]/)) {
      mrzLine1 = line;
      if (i + 1 < lines.length) {
        mrzLine2 = lines[i + 1].replace(/\s/g, '');
      }
      break;
    }
  }

  if (!mrzLine1 || !mrzLine2) return null;

  try {
    // Parse line 1: P<UTOCOGNOME<<NOME<<<<<<
    const namePart = mrzLine1.substring(5); // Skip P<UTO
    const nameParts = namePart.split('<<');
    const surname = (nameParts[0] || '').replace(/</g, ' ').trim();
    const givenName = (nameParts[1] || '').replace(/</g, ' ').trim();

    // Parse line 2: passport number (positions 0-8), DOB (positions 13-18)
    const passportNumber = mrzLine2.substring(0, 9).replace(/</g, '').trim();
    const dobRaw = mrzLine2.substring(13, 19); // YYMMDD

    // Convert DOB from YYMMDD to DD/MM/YYYY
    const year = parseInt(dobRaw.substring(0, 2));
    const month = dobRaw.substring(2, 4);
    const day = dobRaw.substring(4, 6);
    const fullYear = year > 30 ? 1900 + year : 2000 + year;
    const dob = `${day}/${month}/${fullYear}`;

    return {
      name: `${givenName} ${surname}`.trim(),
      dob: dob,
      passport: passportNumber,
      arn: '',
      email: '',
      phone: '',
      source: 'MRZ'
    };
  } catch {
    return null;
  }
}

/**
 * Try to extract passport data from visible text (non-MRZ)
 * Handles messy OCR output from Indian passports
 */
function parseVisibleText(text) {
  const result = {
    name: '',
    dob: '',
    passport: '',
    arn: '',
    email: '',
    phone: '',
    source: 'OCR-text'
  };

  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  let surname = '';
  let givenNames = '';
  let allPassportCandidates = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();
    const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
    const nextLineLower = nextLine.toLowerCase();

    // --- PASSPORT NUMBER ---
    // Indian passport: 1 letter + 7 digits (e.g. J1234567, V0612345)
    // Try multiple patterns - OCR might misread some chars
    const passportMatches = line.match(/[A-Z][0-9]{7}/g);
    if (passportMatches) {
      allPassportCandidates.push(...passportMatches);
    }
    // Also try: letter + 6-8 digits (in case OCR reads extra/fewer digits)
    const passportLoose = line.match(/[A-Z][0-9]{6,8}/g);
    if (passportLoose) {
      allPassportCandidates.push(...passportLoose);
    }

    // Look for passport number near "passport" or "number" label
    if (lower.includes('passport') || lower.includes('number') || lower.includes('no.') || lower.includes('no:')) {
      // Check same line after label
      const afterLabel = line.replace(/.*(?:passport|number|no[.:])\s*/i, '');
      const pMatch = afterLabel.match(/[A-Z][0-9]{6,8}/);
      if (pMatch) {
        result.passport = pMatch[0].substring(0, 8); // Take max 8 chars (1 letter + 7 digits)
      }
      // Check next line
      if (!result.passport && nextLine) {
        const pNext = nextLine.match(/[A-Z][0-9]{6,8}/);
        if (pNext) {
          result.passport = pNext[0].substring(0, 8);
        }
      }
    }

    // --- DATE OF BIRTH ---
    // Look for DD/MM/YYYY pattern
    const dateMatch = line.match(/(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{4})/);
    if (dateMatch && !result.dob) {
      // First date found near "birth"/"Date of Birth" keyword
      if (lower.includes('birth') || lower.includes('nascita') || lower.includes('dob') ||
          lower.includes('date of b') || (i > 0 && lines[i-1].toLowerCase().includes('birth'))) {
        result.dob = dateMatch[0].replace(/[\.\-]/g, '/');
      }
    }

    // Also check: if current line has "birth" label, the date might be on the SAME line
    if ((lower.includes('birth') || lower.includes('dob')) && !result.dob) {
      const dobInLine = line.match(/(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{4})/);
      if (dobInLine) {
        result.dob = dobInLine[0].replace(/[\.\-]/g, '/');
      }
      // Or on the next line
      if (!result.dob && nextLine) {
        const dobNext = nextLine.match(/(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{4})/);
        if (dobNext) result.dob = dobNext[0].replace(/[\.\-]/g, '/');
      }
    }

    // --- SURNAME ---
    if (lower.includes('surname') && !surname) {
      // Surname might be on the next line (common in passport OCR)
      if (nextLine && /^[A-Z]{2,}/.test(nextLine.trim())) {
        // Take all uppercase words from next line, filter artifacts
        const words = nextLine.trim().split(/\s+/).filter(w => isLikelyName(w));
        if (words.length > 0) {
          surname = words.join(' ');
        }
      }
      // Or after the label on same line
      const afterLabel = line.replace(/.*surname[:\s]*/i, '').trim();
      if (!surname && afterLabel.length > 1 && /^[A-Z]/.test(afterLabel)) {
        const words = afterLabel.split(/\s+/).filter(w => isLikelyName(w));
        if (words.length > 0) {
          surname = words.join(' ');
        }
      }
    }

    // --- GIVEN NAMES ---
    if ((lower.includes('given name') || lower.includes('given')) && !givenNames) {
      // Given names on next line
      if (nextLine && /^[A-Z]{2,}/.test(nextLine.trim())) {
        const words = nextLine.trim().split(/\s+/).filter(w => isLikelyName(w));
        if (words.length > 0) {
          givenNames = words.join(' ');
        }
      }
      // Or after label
      const afterLabel = line.replace(/.*(?:given name|given)[s:\s]*/i, '').trim();
      if (!givenNames && afterLabel.length > 1 && /^[A-Z]/.test(afterLabel)) {
        const words = afterLabel.split(/\s+/).filter(w => isLikelyName(w));
        if (words.length > 0) {
          givenNames = words.join(' ');
        }
      }
    }

    // --- LOOK FOR ALL-CAPS NAMES after Surname/Given labels ---
    if (/^[A-Z]{3,}(\s+[A-Z]{2,})*$/.test(line.trim())) {
      const prevLine = i > 0 ? lines[i-1].toLowerCase() : '';
      if (prevLine.includes('surname') && !surname) {
        const words = line.trim().split(/\s+/).filter(w => isLikelyName(w));
        surname = words.join(' ');
      } else if ((prevLine.includes('given') || prevLine.includes('name')) && !givenNames) {
        const words = line.trim().split(/\s+/).filter(w => isLikelyName(w));
        givenNames = words.join(' ');
      }
    }
  }

  // Build full name - clean it
  if (givenNames || surname) {
    const rawName = `${givenNames} ${surname}`.trim();
    result.name = cleanName(rawName);
  }

  // If no passport found near label, use the best candidate
  if (!result.passport && allPassportCandidates.length > 0) {
    // Prefer exact 8-char match (1 letter + 7 digits)
    const exact = allPassportCandidates.find(p => /^[A-Z][0-9]{7}$/.test(p));
    result.passport = exact || allPassportCandidates[0].substring(0, 8);
  }

  // If no DOB found with label, take the FIRST date in the entire text (likely DOB)
  if (!result.dob) {
    const allDates = text.match(/(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{4})/g);
    if (allDates && allDates.length > 0) {
      result.dob = allDates[0].replace(/[\.\-]/g, '/');
    }
  }

  return result;
}

module.exports = { extractPassportData };
