const fs = require('fs').promises;
const path = require('path');
let BK_DIRS = require("./config.json").backup_dirs;

async function getFiles(dir) {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    const files = await Promise.all(dirents.map(async (dirent) => {
        const res = path.resolve(dir, dirent.name);
        if (dirent.isSymbolicLink()) {
            return null;
        }
        if (dirent.isDirectory()) {
            return getFiles(res);
        } else {
            try {
                const stats = await fs.stat(res);
                return {
                    path: res,
                    size: stats.size,
                    extension: path.extname(res),
                    created: stats.birthtime,
                    modified: stats.mtime,
                    accessed: stats.atime,
                };
            } catch (err) {
                console.error(`Could not stat file ${res}: ${err}`);
                return null;
            }
        }
    }));
    return files.flat().filter(file => file !== null);
}

async function main(DIR) {
    try {
        const name = DIR.split('/').pop();
        const start = performance.now();
        process.stdout.write(`Indexing files in ${name}... `);
        const files = await getFiles(DIR);
        const end = performance.now();
        console.log(`Indexed ${files.length} files and directories in ${(end - start).toFixed(2)} ms.`);
        await fs.writeFile(path.join(__dirname, `cache/${name}.json`), JSON.stringify(files, null, 2));
    } catch (err) {
        console.error('Error:', err);
    }
}

if (require.main === module) {
    (async () => {
        for (const dir of BK_DIRS) {
            await main(dir).catch(err => console.error(`Error processing directory ${dir}:`, err));
        }
    })();
}

module.exports = {
    getFiles,
    main,
    BK_DIRS
};