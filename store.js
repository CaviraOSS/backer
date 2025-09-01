const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const config = require('./config.json');

const DIR = process.argv[2]
if (!DIR) {
    console.error('No directory specified. Please provide a directory name.');
    process.exit(1);
}

const CONTENT_DIR = path.join(`${config.backup_location}/${DIR}`);
const FILES_DIR = path.join(CONTENT_DIR, 'files');
const BACKUPS_DIR = path.join(CONTENT_DIR, 'backups');
const META_DIR = path.join(CONTENT_DIR, 'META');
const MASTER_INDEX_FILE = path.join(META_DIR, 'master.json');
const INDEX_FILE = path.join(CONTENT_DIR, 'index.json');
const MAX_CONTENT_HISTORY = config?.flags?.MAX_CONTENT_HISTORY ?? 3;
const GC_FREQUENCY = config.flags?.GC_FREQUENCY ?? 2000;
const LINE_CLEAR_LENGTH = config?.flags?.LINE_CLEAR_LENGTH ?? 80;
const ETA_SAMPLE_SIZE = config?.flags?.ETA_SAMPLE_SIZE ?? 3;
const INDEX_SAVE_FREQUENCY = config?.flags?.INDEX_SAVE_FREQUENCY ?? 10000;
const MEMORY_CHECK_FREQUENCY = config?.flags?.MEMORY_CHECK_FREQUENCY ?? 5000;
const PROGRESS_UPDATE_FREQUENCY = config?.flags?.PROGRESS_UPDATE_FREQUENCY ?? 250;

let start = new Date();
let progress = 0;
let processedFiles = new Set();
let etaSamples = [];
let index = {};
let existingFiles = new Set();

try {
    fs.mkdirSync(CONTENT_DIR, { recursive: true });
    fs.mkdirSync(FILES_DIR, { recursive: true });
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.mkdirSync(META_DIR, { recursive: true });
} catch (e) {
}

try {
    const files = fs.readdirSync(FILES_DIR);
    for (const file of files) {
        if (file.endsWith('.gz')) {
            existingFiles.add(file.slice(0, -3));
        }
    }
} catch (e) {
}

async function loadIndex() {
    try {
        if (fs.existsSync(MASTER_INDEX_FILE)) {
            return await loadFromMetaDirectory();
        }
        
        if (fs.existsSync(INDEX_FILE)) {
            console.log('Migrating from legacy index.json...');
            const indexData = fs.readFileSync(INDEX_FILE, 'utf8');
            const legacyIndex = JSON.parse(indexData);
            await migrateToMetaDirectory(legacyIndex);
            return legacyIndex;
        } else if (fs.existsSync(INDEX_FILE + '.gz')) {
            console.log('Migrating from legacy compressed index...');
            const compressedData = fs.readFileSync(INDEX_FILE + '.gz');
            const decompressed = zlib.gunzipSync(compressedData);
            const legacyIndex = JSON.parse(decompressed.toString('utf8'));
            await migrateToMetaDirectory(legacyIndex);
            return legacyIndex;
        } else {
            const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
            if (fs.existsSync(chunksDir)) {
                console.log('Migrating from legacy chunked index...');
                const legacyIndex = await loadLegacyChunkedIndex();
                await migrateToMetaDirectory(legacyIndex);
                return legacyIndex;
            }
        }
        
        return {};
    } catch (e) {
        console.log('Error loading index, starting fresh:', e.message);
        return {};
    }
}

async function loadFromMetaDirectory() {
    try {
        const masterData = fs.readFileSync(MASTER_INDEX_FILE, 'utf8');
        const masterIndex = JSON.parse(masterData);
        
        let combinedIndex = {};
        
        for (const chunkInfo of masterIndex.chunks) {
            try {
                const chunkPath = path.join(META_DIR, chunkInfo.filename);
                const compressedData = fs.readFileSync(chunkPath);
                const decompressed = zlib.gunzipSync(compressedData);
                const chunkData = JSON.parse(decompressed.toString('utf8'));
                Object.assign(combinedIndex, chunkData);
            } catch (chunkError) {
                console.log(`Warning: Failed to load chunk ${chunkInfo.filename}:`, chunkError.message);
            }
        }
        
        return combinedIndex;
    } catch (e) {
        throw new Error(`Failed to load from META directory: ${e.message}`);
    }
}

async function loadLegacyChunkedIndex() {
    const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
    const chunkFiles = fs.readdirSync(chunksDir).filter(f => f.startsWith('chunk_') && f.endsWith('.json.gz'));
    let combinedIndex = {};
    
    for (const chunkFile of chunkFiles) {
        try {
            const chunkPath = path.join(chunksDir, chunkFile);
            const compressedData = fs.readFileSync(chunkPath);
            const decompressed = zlib.gunzipSync(compressedData);
            const chunkData = JSON.parse(decompressed.toString('utf8'));
            Object.assign(combinedIndex, chunkData);
        } catch (e) {
            console.log(`Warning: Failed to load legacy chunk ${chunkFile}:`, e.message);
        }
    }
    
    return combinedIndex;
}

async function migrateToMetaDirectory(legacyIndex) {
    try {
        console.log('Migrating to META directory structure...');
        await saveToMetaDirectory(legacyIndex);
        
        try {
            if (fs.existsSync(INDEX_FILE)) await fs.promises.unlink(INDEX_FILE);
            if (fs.existsSync(INDEX_FILE + '.gz')) await fs.promises.unlink(INDEX_FILE + '.gz');
            
            const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
            if (fs.existsSync(chunksDir)) {
                const chunkFiles = fs.readdirSync(chunksDir);
                for (const chunkFile of chunkFiles) {
                    await fs.promises.unlink(path.join(chunksDir, chunkFile));
                }
                fs.rmdirSync(chunksDir);
            }
        } catch (cleanupError) {
            console.log('Note: Some legacy files could not be cleaned up:', cleanupError.message);
        }
        
        console.log('Migration to META directory completed');
    } catch (e) {
        console.error('Migration failed:', e.message);
    }
}

let list;
try {
    const listData = fs.readFileSync(path.join(__dirname, `cache/${DIR}.json`), 'utf8');
    list = JSON.parse(listData);
} catch (e) {
    console.error(`Error reading cache/${DIR}.json:`, e.message);
    process.exit(1);
}

async function getFileHashStream(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5');
        const stream = fs.createReadStream(filePath);
        
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

async function compressAndStore(filePath, storedFilePath) {
    try {
        const readStream = fs.createReadStream(filePath);
        const writeStream = fs.createWriteStream(storedFilePath + '.gz');
        const gzipStream = zlib.createGzip({ level: config?.flags?.COMPRESSION_LEVEL ?? 1 });
        
        return new Promise((resolve, reject) => {
            readStream.pipe(gzipStream).pipe(writeStream);
            
            writeStream.on('finish', () => resolve(true));
            readStream.on('error', reject);
            gzipStream.on('error', reject);
            writeStream.on('error', reject);
        });
    } catch (error) {
        console.error(`Error compressing file: ${error.message}`);
        return false;
    }
}

async function backupIndex() {
    try {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        
        if (fs.existsSync(META_DIR)) {
            const backupMetaDir = path.join(BACKUPS_DIR, `META_${timestamp}`);
            fs.mkdirSync(backupMetaDir, { recursive: true });
            
            const metaFiles = fs.readdirSync(META_DIR);
            for (const metaFile of metaFiles) {
                const srcPath = path.join(META_DIR, metaFile);
                const destPath = path.join(backupMetaDir, metaFile);
                await fs.promises.copyFile(srcPath, destPath);
            }
            return;
        }
        
        const backupPath = path.join(BACKUPS_DIR, `index_${timestamp}.json`);
        
        if (fs.existsSync(INDEX_FILE)) {
            await fs.promises.copyFile(INDEX_FILE, backupPath);
        } else if (fs.existsSync(INDEX_FILE + '.gz')) {
            await fs.promises.copyFile(INDEX_FILE + '.gz', backupPath + '.gz');
        } else {
            const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
            if (fs.existsSync(chunksDir)) {
                const backupChunksDir = path.join(BACKUPS_DIR, `index_chunks_${timestamp}`);
                fs.mkdirSync(backupChunksDir, { recursive: true });
                
                const chunkFiles = fs.readdirSync(chunksDir).filter(f => f.startsWith('chunk_'));
                for (const chunkFile of chunkFiles) {
                    const srcPath = path.join(chunksDir, chunkFile);
                    const destPath = path.join(backupChunksDir, chunkFile);
                    await fs.promises.copyFile(srcPath, destPath);
                }
            }
        }
    } catch (error) {
        console.error('Error backing up index:', error.message);
    }
}

function updateIndex(filePath, metaRecord) {
    index[filePath] = metaRecord;
}

async function saveIndex(saveType = 'incremental') {
    try {
        await saveToMetaDirectory(index, saveType);
    } catch (error) {
        console.error('Error saving index:', error.message);
        try {
            console.log('Attempting emergency legacy save...');
            await saveLegacyChunkedIndex();
        } catch (fallbackError) {
            console.error('Emergency save failed:', fallbackError.message);
        }
    }
}

async function saveToMetaDirectory(indexToSave) {
    const indexKeys = Object.keys(indexToSave);
    const chunkSize = 25000;
    const totalChunks = Math.ceil(indexKeys.length / chunkSize);
    
    const masterIndex = {
        version: "2.0",
        created: new Date().toISOString(),
        totalFiles: indexKeys.length,
        totalChunks: totalChunks,
        chunkSize: chunkSize,
        chunks: []
    };
    
    for (let i = 0; i < totalChunks; i++) {
        const startIdx = i * chunkSize;
        const endIdx = Math.min(startIdx + chunkSize, indexKeys.length);
        const chunkKeys = indexKeys.slice(startIdx, endIdx);
        
        const chunkData = {};
        for (const key of chunkKeys) {
            chunkData[key] = indexToSave[key];
        }
        
        const chunkFilename = `index_${i.toString().padStart(4, '0')}.json.gz`;
        const chunkPath = path.join(META_DIR, chunkFilename);
        const tempChunkPath = chunkPath + '.tmp';
        
        try {
            const chunkJson = JSON.stringify(chunkData);
            const compressed = zlib.gzipSync(chunkJson);
            await fs.promises.writeFile(tempChunkPath, compressed);
            await fs.promises.rename(tempChunkPath, chunkPath);
            
            masterIndex.chunks.push({
                filename: chunkFilename,
                files: chunkKeys.length,
                startPath: chunkKeys[0],
                endPath: chunkKeys[chunkKeys.length - 1],
                size: compressed.length
            });
            
        } catch (chunkError) {
            console.error(`Error saving chunk ${i}:`, chunkError.message);
            try {
                await fs.promises.unlink(tempChunkPath);
            } catch (e) {}
        }
    }
    
    try {
        const tempMasterPath = MASTER_INDEX_FILE + '.tmp';
        const masterJson = JSON.stringify(masterIndex, null, 2);
        await fs.promises.writeFile(tempMasterPath, masterJson, 'utf8');
        await fs.promises.rename(tempMasterPath, MASTER_INDEX_FILE);
    } catch (masterError) {
        throw new Error(`Failed to save master index: ${masterError.message}`);
    }
    
    await cleanupOldIndexFiles();
}

async function cleanupOldIndexFiles() {
    try {
        if (fs.existsSync(INDEX_FILE)) await fs.promises.unlink(INDEX_FILE);
        if (fs.existsSync(INDEX_FILE + '.gz')) await fs.promises.unlink(INDEX_FILE + '.gz');
        
        const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
        if (fs.existsSync(chunksDir)) {
            const chunkFiles = fs.readdirSync(chunksDir);
            for (const chunkFile of chunkFiles) {
                await fs.promises.unlink(path.join(chunksDir, chunkFile));
            }
            fs.rmdirSync(chunksDir);
        }
    } catch (e) {
    }
}

async function saveLegacyChunkedIndex() {
    const chunksDir = path.join(CONTENT_DIR, 'index_chunks');
    
    try {
        fs.mkdirSync(chunksDir, { recursive: true });
    } catch (e) {}
    
    try {
        const oldChunks = fs.readdirSync(chunksDir).filter(f => f.startsWith('chunk_'));
        for (const chunk of oldChunks) {
            await fs.promises.unlink(path.join(chunksDir, chunk));
        }
    } catch (e) {}
    
    const indexKeys = Object.keys(index);
    const chunkSize = 50000;
    const totalChunks = Math.ceil(indexKeys.length / chunkSize);
    
    for (let i = 0; i < totalChunks; i++) {
        const startIdx = i * chunkSize;
        const endIdx = Math.min(startIdx + chunkSize, indexKeys.length);
        const chunkKeys = indexKeys.slice(startIdx, endIdx);
        
        const chunkData = {};
        for (const key of chunkKeys) {
            chunkData[key] = index[key];
        }
        
        const chunkFile = path.join(chunksDir, `chunk_${i.toString().padStart(4, '0')}.json.gz`);
        const tempChunkFile = chunkFile + '.tmp';
        
        try {
            const chunkJson = JSON.stringify(chunkData);
            const compressed = zlib.gzipSync(chunkJson);
            await fs.promises.writeFile(tempChunkFile, compressed);
            await fs.promises.rename(tempChunkFile, chunkFile);
        } catch (chunkError) {
            console.error(`Error saving legacy chunk ${i}:`, chunkError.message);
            try {
                await fs.promises.unlink(tempChunkFile);
            } catch (e) {}
        }
    }
    
    console.log(`Emergency: Index saved as ${totalChunks} legacy chunks`);
}

async function processAllFiles() {
    for (let i = 0; i < list.length; i++) {
        const fileInfo = list[i];
        
        if (processedFiles.has(fileInfo.path)) {
            progress++;
            continue;
        }
        
        const indexEntry = index[fileInfo.path];
        if (indexEntry) {
            const latestEntry = indexEntry.timeline[indexEntry.latest];
            if (latestEntry && latestEntry.modified >= fileInfo.modified) {
                processedFiles.add(fileInfo.path);
                progress++;
                continue;
            }
        }
        
        try {
            let contentHash;
            try {
                contentHash = await getFileHashStream(fileInfo.path);
            } catch (readError) {
                if (readError.code === 'ENXIO' || readError.code === 'ENOTDIR' || readError.code === 'EISDIR') {
                    processedFiles.add(fileInfo.path);
                    progress++;
                    continue;
                }
                throw readError;
            }
            
            if (!existingFiles.has(contentHash)) {
                const storedFilePath = path.join(FILES_DIR, contentHash);
                const success = await compressAndStore(fileInfo.path, storedFilePath);
                if (!success) {
                    console.error(`Failed to compress and store: ${fileInfo.path}`);
                    processedFiles.add(fileInfo.path);
                    progress++;
                    continue;
                }
                existingFiles.add(contentHash);
            }
            
            let metaRecord;
            const existingMeta = indexEntry;
            if (!existingMeta) {
                metaRecord = {
                    latest: 0,
                    path: fileInfo.path,
                    timeline: [{
                        modified: fileInfo.modified,
                        stored: new Date().toISOString(),
                        path: contentHash
                    }]
                };
            } else {
                const latestEntry = existingMeta.timeline[existingMeta.latest];
                if (latestEntry.modified < fileInfo.modified) {
                    metaRecord = {
                        latest: existingMeta.timeline.length,
                        path: existingMeta.path,
                        timeline: [...existingMeta.timeline, {
                            modified: fileInfo.modified,
                            stored: new Date().toISOString(),
                            path: contentHash
                        }]
                    };
                    
                    if (metaRecord.timeline.length > MAX_CONTENT_HISTORY) {
                        const keepFrom = metaRecord.timeline.length - MAX_CONTENT_HISTORY;
                        metaRecord.timeline = metaRecord.timeline.slice(keepFrom);
                        metaRecord.latest = metaRecord.timeline.length - 1;
                    }
                } else {
                    metaRecord = existingMeta;
                }
            }
            
            updateIndex(fileInfo.path, metaRecord);
            
        } catch (error) {
            if (error.code === 'ENXIO' || error.code === 'ENOTDIR' || error.code === 'EISDIR' || error.code === 'ENOENT') {
            } else {
                console.error(`Error processing ${fileInfo.path}: ${error.message}`);
            }
        }
        
        processedFiles.add(fileInfo.path);
        progress++;
        
        if (progress % PROGRESS_UPDATE_FREQUENCY === 0) {
            const currentTime = new Date();
            const elapsed = currentTime - start;
            
            etaSamples.push({ progress, elapsed });
            if (etaSamples.length > ETA_SAMPLE_SIZE) {
                etaSamples.shift();
            }
            
            let eta;
            if (etaSamples.length >= 2) {
                const firstSample = etaSamples[0];
                const lastSample = etaSamples[etaSamples.length - 1];
                const progressDiff = lastSample.progress - firstSample.progress;
                const timeDiff = lastSample.elapsed - firstSample.elapsed;
                const rate = progressDiff / timeDiff;
                eta = (list.length - progress) / rate;
            } else {
                eta = (elapsed / progress) * (list.length - progress);
            }
            
            const percentage = ((progress / list.length) * 100).toFixed(1);
            const etaSeconds = Math.round(eta / 1000);
            const line = `/${DIR} [${percentage}%] (${progress}/${list.length} files) ETA: ${etaSeconds}s`;
            
            process.stdout.write('\r' + ' '.repeat(LINE_CLEAR_LENGTH) + '\r' + line);
        }
        
        if (progress % GC_FREQUENCY === 0 && global.gc) {
            global.gc();
        }
        
        if (progress % MEMORY_CHECK_FREQUENCY === 0) {
            const memUsage = process.memoryUsage();
            if (memUsage.heapUsed > 1024 * 1024 * 1024) {
                console.log(`\nMemory warning: ${Math.round(memUsage.heapUsed / 1024 / 1024)}MB used`);
                if (global.gc) global.gc();
            }
        }
        
        if (progress % INDEX_SAVE_FREQUENCY === 0) {
            process.stdout.write(' [saving...]');
            await saveIndex();
            process.stdout.write(' [saved]');
        }
        
        if (progress % 2000 === 0) {
            await new Promise(resolve => setImmediate(resolve));
            
            if (processedFiles.size > 100000) {
                processedFiles.clear();
            }
        }
    }
}

async function main() {
    try {
        index = await loadIndex();
        
        await backupIndex();
        await processAllFiles();
        await saveIndex('final'); 
        
        let end = new Date();
        const duration = end - start;
        const hours = Math.floor(duration / 3600000);
        const minutes = Math.floor((duration % 3600000) / 60000);
        const seconds = Math.floor((duration % 60000) / 1000);
        const milliseconds = duration % 1000;

        let timeString = "";
        if (hours > 0) timeString += `${hours}h `;
        if (minutes > 0) timeString += `${minutes}m `;
        if (seconds > 0) timeString += `${seconds}s `;
        timeString += `${milliseconds}ms`;

        const finalMessage = `/${DIR} [100%] (${progress}/${list.length} files) completed in: ${timeString.trim()}`;
        process.stdout.write('\r' + ' '.repeat(LINE_CLEAR_LENGTH) + '\r' + finalMessage + '\n');
    } catch (error) {
        console.error('Error during processing:', error.message);
        process.exit(1);
    }
}

main();