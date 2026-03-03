const fs = require('fs');
const path = require('path');

let pdfParse, Tesseract, puppeteer;
try {
    pdfParse = require('pdf-parse');
    Tesseract = require('tesseract.js');
    puppeteer = require('puppeteer');
} catch (error) {
    console.error("Missing dependencies. Make sure npm install is run.", error.message);
    process.exit(1);
}

const TARGET_DIR = path.join(__dirname, 'passport all');

function parseAllMRZs(text) {
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 10);
    const results = [];

    for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].replace(/\s/g, '');
        if (line.match(/^P[<>]/)) {
            const mrzLine1 = line;
            let j = i + 1;
            let mrzLine2 = '';

            while (j < lines.length && j <= i + 3) {
                if (lines[j].replace(/\s/g, '').length >= 35) {
                    mrzLine2 = lines[j].replace(/\s/g, '');
                    break;
                }
                j++;
            }

            if (mrzLine2) {
                try {
                    const namePart = mrzLine1.substring(5);
                    const nameParts = namePart.split('<<');
                    const surname = (nameParts[0] || '').replace(/</g, ' ').trim();
                    const givenName = (nameParts[1] || '').replace(/</g, ' ').trim();

                    let passportNumber = mrzLine2.substring(0, 9).replace(/</g, '').trim();
                    passportNumber = passportNumber.replace(/O/g, '0');

                    const dobRaw = mrzLine2.substring(13, 19);
                    const year = parseInt(dobRaw.substring(0, 2));
                    const month = dobRaw.substring(2, 4);
                    const day = dobRaw.substring(4, 6);
                    const fullYear = year > 30 ? 1900 + year : 2000 + year;
                    const dob = `${day}/${month}/${fullYear}`;

                    let name = `${givenName} ${surname}`.trim().toLowerCase().replace(/\b\w/g, c => c.toUpperCase());

                    if (name.length > 2 && passportNumber.length > 5) {
                        if (!results.find(r => r.passport.includes(passportNumber) || passportNumber.includes(r.passport))) {
                            results.push({
                                name: name,
                                dob: dob,
                                passport: passportNumber,
                                arn: 'ITAM00000000',
                                email: 'KMRNNWR11@GMAIL.COM',
                                phone: '3518241173'
                            });
                        }
                    }
                } catch (e) { }
            }
        }
    }
    return results;
}

function parsePassportsFromUnstructuredText(text) {
    let results = [];
    const matches = text.match(/[A-Z][0-9]{7}/g);
    if (matches) {
        for (const match of matches) {
            results.push({
                passport: match,
                name: "Non trovato",
                dob: "Non trovato",
                arn: 'ITAM00000000',
                email: 'KMRNNWR11@GMAIL.COM',
                phone: '3518241173'
            });
        }
    }
    return results;
}

async function extractTextFromPDF(filePath) {
    try {
        const dataBuffer = fs.readFileSync(filePath);
        const data = await pdfParse(dataBuffer);
        return data.text || '';
    } catch (e) {
        return '';
    }
}

async function processPdf(filePath) {
    let text = await extractTextFromPDF(filePath);
    let results = parseAllMRZs(text);
    if (results.length > 0) return results;

    console.log(`[OCR needed] ${path.basename(filePath)}`);
    const screenshotPath = filePath + '.png';
    let browser;
    try {
        browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
        const page = await browser.newPage();
        await page.setViewport({ width: 1200, height: 2400 });
        const absPath = path.resolve(filePath).replace(/\\/g, '/');
        const fileUrl = 'file:///' + absPath;

        await page.goto(fileUrl, { waitUntil: 'networkidle2', timeout: 15000 });
        await new Promise(r => setTimeout(r, 2000));

        await page.screenshot({ path: screenshotPath });

        const { data } = await Tesseract.recognize(screenshotPath, 'eng');
        text = data.text;

        if (fs.existsSync(screenshotPath)) fs.unlinkSync(screenshotPath);

        results = parseAllMRZs(text);
        if (results.length > 0) return results;

        results = parsePassportsFromUnstructuredText(text);
        if (results.length > 0) {
            const unique = [];
            for (const r of results) {
                if (!unique.find(u => u.passport === r.passport)) unique.push(r);
            }
            return unique;
        }

    } catch (e) {
        console.error("Puppeteer/OCR error:", e.message);
        if (fs.existsSync(screenshotPath)) fs.unlinkSync(screenshotPath);
    } finally {
        if (browser) await browser.close();
    }

    return [];
}

async function main() {
    const files = fs.readdirSync(TARGET_DIR).filter(f => f.endsWith('.pdf'));
    let allPassports = [];
    for (const file of files) {
        console.log(`Processing ${file}...`);
        const filePath = path.join(TARGET_DIR, file);
        const extracted = await processPdf(filePath);

        if (extracted.length > 0) {
            extracted.forEach(p => p.file = file);
            allPassports.push(...extracted);
            console.log(`Found ${extracted.length} in ${file}`);
        } else {
            console.log(`Found 0 in ${file}`);
            allPassports.push({
                file: file,
                warning: "Richiede inserimento manuale o OCR di più pagine.",
                arn: 'ITAM00000000',
                email: 'KMRNNWR11@GMAIL.COM',
                phone: '3518241173'
            })
        }
    }

    fs.writeFileSync(path.join(__dirname, 'passports.json'), JSON.stringify(allPassports, null, 2));
    console.log('DONE!');
}
main();
