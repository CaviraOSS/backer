const files = require('./files');
const cjson = require('./config.json');

async function main() {
    try {
        for (const dir of cjson.backup_dirs) {
            await files.main(dir);
        }
        console.log("\nStoring files...")
        for (let dir of cjson.backup_dirs) {
            dir = dir.startsWith('/') ? dir.slice(1) : dir;
            const storeProcess = require('child_process').spawn('sudo', ['node', '--max-old-space-size=16384', '--expose-gc', './store.js', dir], { stdio: 'inherit' });
            storeProcess.on('close', (code) => {
                if (code !== 0) {
                    console.error(`Store process exited with code ${code}`);
                }
            });
            storeProcess.on('error', (err) => {
                console.error(`Error starting store.js for directory ${dir}:`, err);
            });
            await new Promise(resolve => storeProcess.on('close', resolve));
        }
        console.log("\nSuccessfully stored all files.");
    } catch (error) {
        console.error('An error occurred:', error.message);
    }
}

if (require.main === module) {
    main();
}

module.exports = { main };