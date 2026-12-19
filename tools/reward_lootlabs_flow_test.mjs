// =============================================================================
// THE LOOTLABS FLOW, END TO END
// =============================================================================
// LootLabs differs from Linkvertise in one important way: the browser never
// holds the proof. LootLabs calls the worker's postback URL server-to-server
// with click_id, ip and unique_id, and the visitor's page learns about it on
// its next poll (about every 4 seconds).
//
// That makes three things load-bearing, and each is checked here:
//
//   1. the postback is AUTHENTICATED (the shared secret in the URL). Without
//      it anyone could complete a checkpoint by calling the URL.
//   2. it is BOUND TO THE VISITOR by the IP the provider reported. A click
//      made on one machine must not complete another machine's checkpoint.
//   3. the parked click is SPENT once - a replayed postback cannot mint a
//      second key.
//
// Nothing here talks to LootLabs: the postback is the documented mechanism
// and it is what the worker consumes.
//
// Run: node tools/reward_lootlabs_flow_test.mjs
// =============================================================================

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url);
const worker = (await import(new URL('For Cloudflare/worker.js', ROOT))).default;
const { OWNER_CODE_PLAIN, OWNER_CODE_HASH } = await import(new URL('tools/owner_code_test_helper.mjs', ROOT));

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { console.log('  ok   ' + name); pass++; }
    else { console.log('  FAIL ' + name + (detail ? ' - ' + detail : '')); fail++; }
};

function makeKV() {
    const store = new Map();
    return {
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async put(k, v) { store.set(k, String(v)); },
        async delete(k) { store.delete(k); },
        async list(o = {}) {
            const p = String(o.prefix || '');
            const names = [...store.keys()].filter(k => k.startsWith(p)).sort();
            return { keys: names.slice(0, 100).map(name => ({ name })), list_complete: true, cursor: null };
        },
        _store: store
    };
}

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('migrations/0001_init.sql', ROOT), 'utf8'));
const env = {
    LOADERS_KV: makeKV(), SH_SETUP_TOKEN: 'SETUP', SH_BASE_URL: 'https://t.workers.dev',
    SH_OWNER_CODE_HASH: OWNER_CODE_HASH, SH_SESSION_SECRET: 'sess-secret', SH_DB: db
};
const IP = '203.0.113.77';
const call = async (method, path, body, ip = IP) => {
    const res = await worker.fetch(new Request('https://t.workers.dev' + path, {
        method, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
        body: body ? JSON.stringify(body) : undefined
    }), env, { waitUntil() { } });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = {}; }
    return { status: res.status, text, ...json };
};

console.log('');
console.log('LOOTLABS FLOW   postback -> visitor poll -> key');
console.log('-'.repeat(72));

const login = await call('POST', '/sh/login', { code: OWNER_CODE_PLAIN });
const token = login.token;
const SECRET = 'LL-SHARED-SECRET';
const save = await call('POST', '/sh/reward/save', {
    token,
    reward: {
        name: 'LootFlow', keyDurationH: 1, maxKeys: 1, cooldownH: 0,
        checkpoints: [
            { id: 'cp_ll', name: 'Loot', provider: 'lootlabs', shortUrl: 'https://loot-link.com/s?abc', settings: { apiKey: SECRET } }
        ]
    }
});
const RID = save.rid;
check('the owner publishes a Lootlabs reward', save.ok === true && !!RID);

// The visitor opens the reward page and presses Start.
const FP = 'fplootvisitor01';
const start = await call('POST', '/sh/reward/start', { rid: RID, fp: FP });
check('the Lootlabs step opens for the visitor', start.ok === true && start.step && start.step.provider === 'lootlabs');

// LootLabs finishes the task and calls the postback with the shared secret.
const pbPath = (click, ip, key = SECRET) => '/sh/reward/postback?rid=' + RID
    + '&step=0&key=' + encodeURIComponent(key) + '&click_id=' + encodeURIComponent(click)
    + (ip ? '&ip=' + encodeURIComponent(ip) : '');

const before = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=' + FP + '&sid=' + (start.sid || ''));
check('the page is told no postback has arrived yet', before.postbackSeen === false,
    'postbackSeen=' + before.postbackSeen);

const badSecret = await call('GET', pbPath('llclick-bad', IP, 'WRONG'));
check('a postback with the wrong secret is refused', badSecret.ok === false, badSecret.text.slice(0, 120));

// The exact production call: click_id EMPTY, ip and unique_id real.
{
    const uPath = '/sh/reward/postback?rid=' + RID + '&step=0&key=' + encodeURIComponent(SECRET)
        + '&click_id=&ip=' + IP + '&unique_id=ULEGIT-1';
    const u = await call('GET', uPath);
    check('an empty click_id falls back to unique_id', u.ok === true, u.text.slice(0, 120));
    check('and the click is parked under that unique id',
        env.LOADERS_KV._store.has('sh_rclk_ULEGIT-1'));
}

// The shape actually observed in production: the owner typed the macros into
// the url AND selected the parameters, so LootLabs appended them again:
//     click_id={CLICK_ID}&click_id=<real>&ip={IP}&ip=<real>
// The literal placeholder comes FIRST, so a plain searchParams.get() reads it.
const dupPath = '/sh/reward/postback?rid=' + RID + '&step=0&key=' + encodeURIComponent(SECRET)
    + '&click_id=' + encodeURIComponent('{CLICK_ID}') + '&click_id=llclick-1'
    + '&ip=' + encodeURIComponent('{IP}') + '&ip=' + IP
    + '&unique_id=' + encodeURIComponent('{UNIQUE_ID}');
const pb = await call('GET', dupPath);
check('a postback carrying the literal macros too is accepted', pb.ok === true, pb.text.slice(0, 120));
{
    const parked = JSON.parse(env.LOADERS_KV._store.get('sh_rclk_llclick-1') || 'null');
    check('the click is parked under the REAL click id', !!parked);
    check('with the REAL ip, not the placeholder', parked && parked.ip === IP, parked && parked.ip);
    check('nothing is parked under the placeholder text',
        !env.LOADERS_KV._store.has('sh_rclk_{CLICK_ID}'));
}

// The provider may spell the address differently (IPv4-mapped IPv6 form).
const mapped = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=' + FP + '&sid=' + (start.sid || ''), null, '::ffff:' + IP);
check('an IPv4-mapped IPv6 form of the same address still matches', mapped.done === 1,
    'done=' + mapped.done);

// A different machine polls - the parked click is bound to the reported IP.
const otherIp = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=fpothervisitor&sid=' + (start.sid || ''), null, '198.51.100.4');
check('another IP cannot claim the parked click', otherIp.done === 0, 'done=' + otherIp.done);

// The real visitor polls and it counts.
const st = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=' + FP + '&sid=' + (start.sid || ''));
check('the visitor poll picks the click up', st.ok === true && st.done === 1 && st.complete === true,
    JSON.stringify({ done: st.done, complete: st.complete }));

// A replayed postback for the same click id must not open a second session.
const replay = await call('GET', pbPath('llclick-1', IP));
check('the same click replayed is not counted again', replay.ok === true && replay.already === true,
    replay.text.slice(0, 120));

const claim = await call('POST', '/sh/reward/claim', { rid: RID, fp: FP });
check('the key is issued after the verified click',
    claim.ok === true && claim.keys && claim.keys.length === 1 && String(claim.keys[0].key).length >= 32);

// -----------------------------------------------------------------------------
// A LEFTOVER CLICK FROM AN EARLIER RUN
// -----------------------------------------------------------------------------
// LootLabs sends several postbacks per ad session, and a click is only spent
// when it is the one that completed the step - so an extra verified click with
// the visitor's IP routinely stays in the index. A later run (including one
// that never showed an ad) used to consume it. The step must be opened AFTER
// the click was parked.
{
    const start2 = await call('POST', '/sh/reward/start', { rid: RID, fp: FP });
    check('the step re-opens after the claim', start2.ok === true && start2.step && start2.step.i === 0);
    const oldId = 'llclick-old';
    const oldAt = Date.now() - 5000;
    env.LOADERS_KV._store.set('sh_rclk_' + oldId, JSON.stringify({ r: RID, i: 0, at: oldAt, ip: IP, provider: 'lootlabs', verified: true }));
    env.LOADERS_KV._store.set('sh_rclki_' + RID + '_0', JSON.stringify({ clickId: oldId, ip: IP, at: oldAt }));
    const stOld = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=' + FP);
    check('a click parked BEFORE this step opened does not count', stOld.done === 0, 'done=' + stOld.done);
    // The same click, parked after the step opened, is a real ad and counts.
    env.LOADERS_KV._store.set('sh_rclk_' + oldId, JSON.stringify({ r: RID, i: 0, at: Date.now(), ip: IP, provider: 'lootlabs', verified: true }));
    const stNew = await call('GET', '/sh/reward/state?rid=' + RID + '&fp=' + FP);
    check('a click parked AFTER it opened does count', stNew.done === 1, 'done=' + stNew.done);
}

console.log('========================================================================');
console.log(`LOOTLABS FLOW   ${pass} passed, ${fail} failed`);
console.log('========================================================================');
if (fail) process.exit(1);
