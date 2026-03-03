const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const INPUT_FILE = path.join(__dirname, 'passports.json');
const OUTPUT_FILE = path.join(__dirname, 'data', 'profiles.json');

if (!fs.existsSync(INPUT_FILE)) {
    console.error("File passports.json non trovato!");
    process.exit(1);
}

const rawData = JSON.parse(fs.readFileSync(INPUT_FILE, 'utf8'));
const profiles = rawData
    .filter(p => p.passport && p.passport !== 'Non trovato')
    .map(p => ({
        id: uuidv4(),
        name: p.name === 'Non trovato' ? `DA COMPLETARE (${p.passport})` : p.name,
        dob: p.dob === 'Non trovato' ? '' : p.dob,
        passport: p.passport,
        arn: 'ITAM00000000',
        email: 'kmrnnwr11@gmail.com',
        phone: '3518241173',
        status: '',
        fileOrigin: p.file,
        createdAt: new Date().toISOString()
    }));

// Merge with existing if exists, but here we probably want to overwrite since we just did the scan
fs.writeFileSync(OUTPUT_FILE, JSON.stringify(profiles, null, 2));

console.log(`Importati ${profiles.length} profili in data/profiles.json`);
