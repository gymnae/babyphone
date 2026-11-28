// The little the server keeps, in one JSON file under DATA_DIR:
//   - retired rooms (hashes, after a device was removed), so old keys get a clear answer;
//   - push subscriptions of parent phones that turned notifications on, per room;
//   - the server's own push signing keys (VAPID).
// No content, no names, no keys of families. Written atomically, a moment after each change.
import fs from 'fs';
import path from 'path';

export function openStore(dir) {
    const file = path.join(dir, 'babyphone.json');
    let data = {};
    let writable = true;
    try {
        fs.mkdirSync(dir, { recursive: true });
        if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        console.error(`[store] ${file} cannot be used (${e.message}); keeping data in memory only.`);
        writable = false;
    }
    data.retired ||= {};
    data.subs ||= {};
    data.watch ||= {};

    let timer = null;
    function save() {
        if (!writable || timer) return;
        timer = setTimeout(() => {
            timer = null;
            const tmp = `${file}.${process.pid}.tmp`;
            try {
                fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
                fs.renameSync(tmp, file);
            } catch (e) {
                console.error(`[store] writing ${file} failed: ${e.message}`);
            }
        }, 200);
    }
    return { data, save };
}
