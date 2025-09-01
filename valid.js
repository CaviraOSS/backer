const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config.json');

const DIR = "var";
const CONTENT_DIR = path.join(`${config.backup_location}/${DIR}`);
const INDEX_FILE = path.join(CONTENT_DIR, 'index.json');

function getFileHash(filePath) {
    return crypto.createHash('md5').update(filePath).digest('hex');
}

async function validateFiles() {
    console.log(`Starting validation for /${DIR}...`);
    
    let index;
    try {
        if (!fs.existsSync(INDEX_FILE)) {
            console.error('Index file not found. Run store.js first.');
            return;
        }
        
        const indexData = fs.readFileSync(INDEX_FILE, 'utf8');
        index = JSON.parse(indexData);
    } catch (e) {
        console.error('Error reading index file:', e.message);
        return;
    }
    
    let list;
    try {
        const listData = fs.readFileSync(path.join(__dirname, `cache/${DIR}.json`), 'utf8');
        list = JSON.parse(listData);
    } catch (e) {
        console.error(`Error reading ${DIR}.json:`, e.message);
        return;
    }
    
    let validCount = 0;
    let errorCount = 0;
    let missingCount = 0;
    let total = Object.keys(index).length;
    let progress = 0;
    
    console.log(`Validating ${total} indexed files...`);
    
    for (const [filePath, indexEntry] of Object.entries(index)) {
        progress++;
        const percentage = ((progress / total) * 100).toFixed(1);
        process.stdout.write(`\r[${percentage}%] (${progress}/${total}) Validating...`);
        
        try {
            if (!fs.existsSync(filePath)) {
                console.log(`\nWarning: Original file no longer exists: ${filePath}`);
                missingCount++;
                continue;
            }
            
            const hash = getFileHash(filePath);
            const recordPath = path.join(CONTENT_DIR, `${hash}.json`);
            
            if (!fs.existsSync(recordPath)) {
                console.log(`\nError: Stored record missing: ${recordPath}`);
                errorCount++;
                continue;
            }
            
            const recordData = fs.readFileSync(recordPath, 'utf8');
            const record = JSON.parse(recordData);
            
            if (!record.path || !record.modified || !record.contents || !Array.isArray(record.contents)) {
                console.log(`\nError: Invalid record structure for: ${filePath}`);
                errorCount++;
                continue;
            }
            
            const originalStats = fs.statSync(filePath);
            const originalModified = originalStats.mtime.toISOString();
            
            const listEntry = list.find(item => item.path === filePath);
            if (!listEntry) {
                console.log(`\nWarning: File not found in ${DIR}.json: ${filePath}`);
                continue;
            }
            
            const latestContent = record.contents[record.contents.length - 1];
            if (latestContent.modified !== listEntry.modified) {
                console.log(`\nWarning: Stored modification time doesn't match list for: ${filePath}`);
                console.log(`  Stored: ${latestContent.modified}`);
                console.log(`  List: ${listEntry.modified}`);
            }
            
            try {
                const originalContent = fs.readFileSync(filePath, 'utf8');
                if (latestContent.content !== originalContent) {
                    console.log(`\nError: Content mismatch for: ${filePath}`);
                    errorCount++;
                    continue;
                }
            } catch (contentError) {
                console.log(`\nError reading original file content: ${filePath} - ${contentError.message}`);
                errorCount++;
                continue;
            }
            
            if (indexEntry.original_path !== filePath) {
                console.log(`\nError: Index path mismatch for: ${filePath}`);
                errorCount++;
                continue;
            }
            
            if (indexEntry.last_file_hash !== hash) {
                console.log(`\nError: Index hash mismatch for: ${filePath}`);
                errorCount++;
                continue;
            }
            
            validCount++;
            
        } catch (error) {
            console.log(`\nError validating ${filePath}: ${error.message}`);
            errorCount++;
        }
    }
    
    console.log('\n\n=== VALIDATION RESULTS ===');
    console.log(`Total indexed files: ${total}`);
    console.log(`Valid files: ${validCount}`);
    console.log(`Errors: ${errorCount}`);
    console.log(`Missing original files: ${missingCount}`);
    console.log(`Success rate: ${((validCount / total) * 100).toFixed(1)}%`);
    
    if (errorCount === 0 && missingCount === 0) {
        console.log('✅ All files validated successfully!');
    } else if (errorCount > 0) {
        console.log('❌ Validation failed with errors.');
    } else {
        console.log('⚠️  Validation completed with warnings.');
    }
}

async function main() {
    try {
        await validateFiles();
    } catch (error) {
        console.error('Validation failed:', error.message);
        process.exit(1);
    }
}

main();