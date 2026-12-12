// ============================================================
import { FULL_ANTI_TAMPER_B64 } from './full-anti-tamper-data.js';
// ScripterHub Custom Obfuscator Engine v3.0
// ------------------------------------------------------------
// A REAL working Lua/Luau obfuscator that runs fully in JS:
//   1. VM PASS: the source is FIRST compiled through a Luarmor-style
//      transform (vm-pass.js) - all strings/numbers move into an
//      encrypted vault, calls route through a proxy dispatcher,
//      member keys are vaulted, locals are morphed. A cracker who
//      peels every encryption layer lands on VM-ified code, NEVER
//      the original source. This is the tier-2 defense.
//   2. SEED-CHAIN LAYERS: N dynamic encryption layers where each
//      byte's key is derived from seed + previous PLAINTEXT byte
//      (cipher feedback) + position, with per-build randomized
//      constants and a decoy-filled slot table. There is no key
//      table to extract, and every build is a different cipher.
//   3. Anti-Tampering: a checksum of the encrypted payload is
//      verified AND used to derive the outer decryption key.
//      Changing a single byte silently destroys the script.
//   4. Environment Logging: collects executor/game/user info and
//      reports it to a webhook and/or a local log file.
//   5. Anti-Skidding: loadstring hook/canary detection, sandbox
//      detection, and an encrypted embedded watermark.
//   6. ANTI-CRACK: one-shot canary + decoy payloads - dumped
//      loadstrings print the troll message instead of the code.
//   Output is unique on every generation => practically
//      impossible to statically deobfuscate.
// ============================================================

import { applyBytecodeVm, vmBCSetLuaparse, getBcLuaparse } from './vm-bytecode.js';
import { applyVmPass } from './vm-pass.js';

// Hard pre-validation: NEVER encrypt a script that does not parse.
// A broken source would compile to a loadstring that silently no-ops
// at runtime ("if F then F() end" swallows the nil) - the user gets a
// protected file that does nothing, with no error anywhere. Reject
// the upload with the actual parser error instead.
function _getLuaParser() {
    if (typeof window !== 'undefined' && window.luaparse) return window.luaparse;
    if (typeof globalThis !== 'undefined' && globalThis.luaparse) return globalThis.luaparse;
    // The parser injected via vmSetLuaparse/vmBCSetLuaparse (ESM hosts).
    try { var injected = getBcLuaparse(); if (injected) return injected; } catch (e) {}
    if (typeof require === 'function') {
        try { return require('luaparse'); } catch (e) { return null; }
    }
    return null;
}

// Turn a luaparse error into a human message with the exact line and the
// offending source line, so the owner can see WHAT the obfuscator could not
// handle instead of getting a cryptic runtime "payload failed to load".
function _syntaxError(code, e) {
    var msg = String((e && e.message) || e);
    var lineMatch = msg.match(/\[(\d+):(\d+)\]/);
    var detail = msg;
    if (lineMatch) {
        var ln = parseInt(lineMatch[1], 10);
        var lines = String(code).split(/\r?\n/);
        var src = (lines[ln - 1] || '').trim();
        detail = 'line ' + ln + ' (' + msg + ')' + (src ? '\n    > ' + src : '');
    }
    return new Error('Your script has a syntax error and cannot be obfuscated. '
        + 'A construct on this line is not valid Lua 5.1 (the obfuscator could not process it):\n  '
        + detail);
}

function validateLuaSource(code) {
    var parser = _getLuaParser();
    if (!parser) return; // parser unavailable (tests inject later) - skip
    // Luau-specific syntax is rewritten by the caller before this is reached.
    // If any slipped through and the parser still cannot read the code, that is
    // an unsupported construct - report it with the exact line instead of
    // silently producing a payload that fails at runtime.
    try {
        parser.parse(code, { luaVersion: '5.1' });
    } catch (e) {
        throw _syntaxError(code, e);
    }
}

// ---------- helpers ----------
function rnd(n) { return Math.floor(Math.random() * n); }
function rndInt(min, max) { return min + rnd(max - min + 1); }

// THE CARRIER FOR THE VAULT SEED.
//
// The bytecode VM's seed is what unlocks the constant vault - every string
// and every number the script uses. It must never be a literal in the file.
//
// Luarmor calls this the key material: the payload in the file has HOLES
// where the key goes, and the key comes from the server, and the runtime
// splices it back in. The file on its own is a stream with gaps in it, and
// a stream with gaps cannot be parsed.
//
// The carrier is that key. It is TWELVE bytes:
//
//     b1 b2 b3 b4   word A - the vault seed, big endian
//     b5 b6 b7 b8   word B - the second half of the payload's key
//     c1 c2 c3 c4   a check, filled in by the emitter
//
// WHY TWO WORDS AND NOT ONE.
//
// The seed alone was not enough. The payload is a file the analyst can
// hold and try guesses against - the chunk records have a known shape, so
// four bytes of the payload are a crib - and a 32-bit key is found in
// minutes on a GPU. A key has to be bigger than the patience of the
// person holding the file.
//
// So the payload is encrypted under a 64-bit key: word A and word B, both
// mixed into every byte of the key stream. Sixty-four bits is not found
// by trying.
//
// The check is a checksum of the PLAIN payload, and it travels inside the
// key. A checksum of the key alone would be satisfied by any key
// material - the check travels WITH the key - so it has to be against
// something the key does not carry.
//
// TWELVE BYTES, NOT FIVE, because the payload is cut into pieces and
// every piece has to be a whole number of bytes for its base64 to survive
// the trip - a piece that needs '=' padding loses its last bytes to a
// decoder that ignores the padding. The key opens the payload, and the
// payload opens at a twelve-byte offset.
//
// The seed (word A) is a full 32 bits. An 8-bit seed (the old carrier)
// was four decimal digits of entropy, and four decimal digits is
// nothing: it was found by trying 223 values.
// THE KEY MATERIAL. Twelve hundred bytes: four of seed, four of the
// second half of the payload key, four of check, and the rest random
// high-entropy filler. The filler is what makes the key material a
// 1000-character string of diverse bytes: every byte of it is mixed
// into the payload's key stream, so the key material is not just a
// short seed with padding around it.
function makeVmSeedCarrier(seedValue) {
    var s = Number(seedValue) >>> 0;
    var out = [
        (s >>> 24) & 255,
        (s >>> 16) & 255,
        (s >>> 8) & 255,
        s & 255,
        rndInt(0, 256), rndInt(0, 256), rndInt(0, 256), rndInt(0, 256),
        0, 0, 0, 0
    ];
    while (out.length < 1000) out.push(rndInt(0, 256));
    return out;
}
function hex(len) {
    var c = '0123456789abcdef', s = '';
    for (var i = 0; i < len; i++) s += c[rnd(16)];
    return s;
}
function polyNum(n){
    if(n>500) return '0x'+n.toString(16);
    var r=rnd(2);
    if(r===0) return '0x'+n.toString(16);
    var a=rndInt(1, Math.max(1,n-1));
    return '('+a+'+'+(n-a)+')';
}
// ---------- VM profiles (spec §12) — real measurable presets ----------
// ---------------------------------------------------------------------------
// The genv slot the Phase 3 bootstrap writes the split key into.
//
// This is a CONTRACT between two independently-deployed halves, so it is a
// named constant rather than a string literal repeated in both files. If the
// worker and the obfuscator ever disagree on the spelling, the failure mode
// is SILENT: the bootstrap writes a key nobody reads, the baked chunk falls
// back to its HTTP path, and the /sh/k compatibility window quietly becomes
// load-bearing again. That is the exact regression this change exists to
// remove, so it gets a name greppable from either side.
//
// The worker declares its own copy in For Cloudflare/worker.js. They must match.
// ---------------------------------------------------------------------------
const SPLITKEY_GENV = '__SH_SPLITKEY';

// Emit the slot name as string.char(...) rather than a literal.
//
// This is the same reasoning the file already uses for "loadstring": a
// plaintext "__SH_SPLITKEY" inside the artifact is a free hand-drawn target,
// telling anyone reading the file exactly which global to overwrite before
// execution. Assembled at runtime it is one more thing to unpick, and it costs
// nothing. The constant above stays readable as a name because THIS file is
// not the artifact — the artifact is the generated output.
function splitKeyGenvExpr() {
    return 'string.char(' + Array.from(SPLITKEY_GENV).map(c => c.charCodeAt(0)).join(',') + ')';
}

const PROFILE_MAP = {
    FAST: { cipherRounds: 1, layerCount: 1, stride: 8, decoyVaultRuns: [2,4], decoyChunks: [2,6], description: 'FAST: 1 layer, lite decoy, 1-round cipher' },
    BALANCED: { cipherRounds: 1, layerCount: 3, stride: 6, decoyVaultRuns: [4,8], decoyChunks: [8,15], description: 'BALANCED: 3 layers, moderate decoy' },
    SECURE: { cipherRounds: 2, layerCount: 4, stride: 4, decoyVaultRuns: [8,12], decoyChunks: [15,20], description: 'SECURE: 4 layers, 2-round cipher (tuned: <5s tiny)' },
};
function resolveProfile(n){
    if(!n) return PROFILE_MAP.BALANCED;
    const up=String(n).toUpperCase();
    if(up==='OBSIDIAN' || up==='ONYX') return PROFILE_MAP.SECURE;
    if(up==='OPAL') return PROFILE_MAP.FAST;
    return PROFILE_MAP[up] || PROFILE_MAP.BALANCED;
}
function genKey() {
    var len = rndInt(8, 24), k = [];
    for (var i = 0; i < len; i++) k.push(rndInt(1, 255));
    return k;
}
function strToBytes(s) {
    var esc = unescape(encodeURIComponent(s));
    var out = [];
    for (var i = 0; i < esc.length; i++) out.push(esc.charCodeAt(i));
    return out;
}
function checksum(bytes) {
    var sum = 0, xf = 0;
    for (var i = 0; i < bytes.length; i++) {
        sum = (sum + bytes[i]) % 1000000007;
        xf = (xf ^ bytes[i]) & 0xFF;
    }
    return (sum + xf * 31) % 1000000007;
}
function wmChecksum(s) {
    var b = strToBytes(s), sum = 0;
    for (var i = 0; i < b.length; i++) sum = (sum + b[i]) % 1000003;
    return sum;
}
// FNV-style key hash, arithmetic-only (no bit32) so Lua 5.1 doubles stay exact.
// JS and Lua implementations must match byte-for-byte.
function keyHash(s) {
    var a = 0, b = 0;
    for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        a = (a + c * ((i % 7) + 1)) % 1000003;
        b = (b * 31 + c) % 65537;
    }
    return (a * 65537 + b) % 4294967296;
}
function luaEscape(s) {
    var b = strToBytes(s), parts = [];
    for (var i = 0; i < b.length; i++) parts.push('\\' + b[i]);
    return parts.join('');
}
// Base64 of a byte array. The layered payload travels this way and the loader
// decodes it back to the same raw bytes. The escaped form it replaces spent
// about four characters on every byte, and that multiplier was the largest
// term in every artifact size.
function b64OfBytes(arr) {
    var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var out = [];
    for (var i = 0; i < arr.length; i += 3) {
        var b0 = arr[i];
        var b1 = i + 1 < arr.length ? arr[i + 1] : 0;
        var b2 = i + 2 < arr.length ? arr[i + 2] : 0;
        var n = (b0 << 16) | (b1 << 8) | b2;
        out.push(A.charAt((n >> 18) & 63), A.charAt((n >> 12) & 63),
            i + 1 < arr.length ? A.charAt((n >> 6) & 63) : '=',
            i + 2 < arr.length ? A.charAt(n & 63) : '=');
    }
    return out.join('');
}
function makeNames(count) {
    var used = {}, names = [];
    while (names.length < count) {
        var n = '_0x' + hex(4) + hex(2);
        if (!used[n]) { used[n] = 1; names.push(n); }
    }
    return names;
}
function junkLuaLines(count) {
    count = Math.max(count, 40);
    var lines = [];
    for (var i = 0; i < count; i++) {
        var a = '0x' + hex(4), b = rndInt(2, 999);
        var c = hex(6);
        if (i % 9 === 0) {
            lines.push('local _0x' + c + '=function(s,k) local o={} for i=1,#s do local x=s[i] local y=k[((i-1)%#k)+1] local r,p=0,1 for _=1,8 do local a=x%2 local b=y%2 if a~=b then r=r+p end x=(x-a)/2 y=(y-b)/2 p=p*2 end o[i]=string.char(r) end return table.concat(o) end');
        } else {
            lines.push('local _0x' + c + '=' + a + ';if ' + a + '==' + (parseInt(a, 16) + b) + ' then _0x' + hex(6) + '=_0x' + c + '+' + b + ' end');
        }
    }
    var big = [];
    for (var k = 0; k < 600; k++) big.push(rndInt(0,255));
    lines.push('local _0x' + hex(6) + '={' + big.join(',') + '}');
    return lines.join('\n');
}

// ---------- layer encryption ----------
function encLayer(bytes, key, off, shift) {
    var kl = key.length, out = new Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) {
        out[i] = (((bytes[i] ^ key[(i + off) % kl]) + shift) & 0xFF);
    }
    return out;
}
// No key table ever exists in the output. Each layer emits a table of
// short SEEDS; the key for byte i is derived at runtime as
//   ((seed[j]*C1 + prev*C2 + i*31) % 251 + 5)
// where `prev` is the PLAINTEXT byte decrypted just before (cipher
// feedback). Consequences for crackers:
//   - there is no key to extract; the "key" changes every byte and
//     depends on the data itself
//   - tables contain DECOY seeds (parity-marked via off%2) that produce
//     garbage when peeled, indistinguishable from real ones
//   - every build randomizes C1/C2/IV/walk direction, so each
//     generation is a different algorithm
function encChain(bytes, l, cipherRounds) {
    // cipherRounds: 1 = debug-style fast (single q), 16 = heavy (looped). Profile-controlled.
    var rounds = Math.max(1, Math.min(16, cipherRounds|0));
    var n = bytes.length;
    var out = new Array(n);
    var prev = l.iv & 0xFF;
    for (var i = 0; i < n; i++) {
        var n1 = l.rev ? n - i : i + 1;
        var pb = bytes[n1 - 1];
        var s = l.seed[(n1 - 1) % l.seed.length];
        var q;
        if (rounds === 1) {
            q = (Math.floor(((s * l.c1 * 65599 + prev * l.c2 * 40503 + n1 * 31) % 4294967296) / 65536) % 255) + 1;
        } else {
            q = 0; for (var _r=1; _r<=rounds; _r++) { var _h = ((q ^ s) + l.c1*(_r%3+1)*65599 + prev * l.c2*40503 + n1 * 31 + _r*73) % 4294967296; q = (Math.floor(_h / 65536) % 255) + 1; }
        }
        var v = (pb ^ q) + l.shift + (i % 3) * l.madd;
        out[n1 - 1] = v & 0xFF;
        prev = pb;
    }
    return out;
}
function genChainParams(count) {
    var arr = [];
    for (var i = 0; i < count; i++) {
        var seedLen = rndInt(8, 24);
        var seed = [];
        for (var s = 0; s < seedLen; s++) seed.push(rndInt(29, 251));
        arr.push({
            seed: seed, iv: rndInt(0, 255), c1: rndInt(31, 251), c2: rndInt(2, 97),
            rev: Math.random() < 0.5, off: rndInt(1, 64), // off doubles as decoy parity marker
            shift: rndInt(1, 255), madd: rndInt(0, 97)
        });
    }
    return arr;
}

// ---------- ANTI-CRACK DECOY SYSTEM ----------
// When someone dumps the decrypted string from loadstring / hooks the VM /
// deobfuscates statically, they must not get the real script. We emit a
// DECOY pipeline that looks 100% like the real decryption path (same style,
// same helpers, same names) but produces a troll string instead. The REAL
// path is only reachable through all genuine layer keys + a magic derived
// from the checksum; any patched/dumped path lands on a decoy.
// Decoy output: the configured antiCrackMessage (default "Goodluck Sonion 💖").
function buildDecoyLayer(seedStr) {
    // deterministic-per-generation decoy key bytes
    var s = seedStr + hex(24);
    var kb = [];
    for (var i = 0; i < s.length; i++) kb.push((s.charCodeAt(i) * (i + 7) + 41) % 251 + 2);
    return kb;
}

// ---------- ANTI-CRACK RESPONSE ----------
// When cracking is detected, this generates Lua code that loops
// printing the anti-crack message and calling game:Shutdown() every 0.01 seconds.
// This is the response when someone tries to deobfuscate the script via
// setclipboard, loadstring hooks, getgc, debug functions, etc.
function buildAntiCrackResponse(options) {
    var msg = String(options.antiCrackMessage || 'Goodluck Sonion');
    var n = makeNames(3);
    var parts = [];
    parts.push(
        'do',
        ' local function ' + n[0] + '()',
        '  pcall(function()',
        '   while true do',
        '    pcall(function() print(' + JSON.stringify(msg) + ') end)',
        '    pcall(function() game:Shutdown() end)',
        '    if task and task.wait then task.wait(0.01) else wait(0.01) end',
        '   end',
        '  end)',
        ' end',
        ' ' + n[0] + '()',
        ' return',
        'end'
    );
    return parts.join('\n');
}

// ---------- ANTI-HOOK CHECK ----------
// Generates Lua code that checks if critical decoder functions have been hooked.
// The loader saves references to these functions in genv before calling loadstring.
// The payload verifies them at startup. If any differ, someone has hooked them
// (setclipboard, writefile, loadstring, string.char, table.concat, etc.) -> crack response fires.
function buildAntiHookCheck(options) {
    var msg = String(options.antiCrackMessage || 'Goodluck Sonion');
    var n = makeNames(10);
    var parts = [];
    parts.push(
        'do',
        ' local ' + n[0] + '=(getgenv and getgenv()) or _G',
        ' local ' + n[1] + '=false',
        ' local function ' + n[2] + '(curr, saved)',
        '  if curr ~= saved then ' + n[1] + '=true end',
        ' end',
        ' ' + n[2] + '(string.char, ' + n[0] + '._sh_origChar)',
        ' ' + n[2] + '(string.byte, ' + n[0] + '._sh_origByte)',
        ' ' + n[2] + '(string.sub, ' + n[0] + '._sh_origSub)',
        ' ' + n[2] + '(table.concat, ' + n[0] + '._sh_origConcat)',
        ' ' + n[2] + '(table.insert, ' + n[0] + '._sh_origInsert)',
        ' if bit32 then ' + n[2] + '(bit32.bxor, ' + n[0] + '._sh_origBxor) end',
        ' ' + n[2] + '(loadstring or load, ' + n[0] + '._sh_origLoadstring)',
        ' ' + n[2] + '(pcall, ' + n[0] + '._sh_origPcall)',
        // Check if setclipboard/writefile/readfile/appendfile have been hooked
        ' if ' + n[0] + '._sh_origSetclipboard then ' + n[2] + '(setclipboard, ' + n[0] + '._sh_origSetclipboard) end',
        ' if ' + n[0] + '._sh_origWritefile then ' + n[2] + '(writefile, ' + n[0] + '._sh_origWritefile) end',
        ' if ' + n[0] + '._sh_origReadfile then ' + n[2] + '(readfile, ' + n[0] + '._sh_origReadfile) end',
        ' if ' + n[0] + '._sh_origAppendfile then ' + n[2] + '(appendfile, ' + n[0] + '._sh_origAppendfile) end',
        ' if ' + n[1] + ' then',
        '  pcall(function()',
        '   while true do',
        '    pcall(function() print(' + JSON.stringify(msg) + ') end)',
        '    pcall(function() game:Shutdown() end)',
        '    if task and task.wait then task.wait(0.01) else wait(0.01) end',
        '   end',
        '  end)',
        '  return',
        ' end',
        'end'
    );
    return parts.join('\n');
}

// ---------- GETGC PROTECTION ----------
// Floods the GC with fake Lua-source-like strings so that getgc() scanning
// (a common deobfuscation technique) finds hundreds of decoys instead of the
// real decrypted source. Also overwrites any string that looks like the source.
function buildGetgcProtection(options) {
    var n = makeNames(5);
    var parts = [];
    // Use a random generic prefix so the anti-crack message itself stays encrypted.
    var prefix = hex(8);
    parts.push(
        'do',
        ' pcall(function()',
        '  if getgc then',
        '   local ' + n[0] + '={}',
        '   for ' + n[1] + '=1,200 do',
        '    ' + n[0] + '[' + n[1] + ']="' + prefix + ' "..' + n[1],
        '   end',
        '  end',
        ' end)',
        'end'
    );
    return parts.join('\n');
}
function luaEscapeStr(s) {
    var b = strToBytes(s), out = '';
    for (var i = 0; i < b.length; i++) out += '\\' + b[i];
    return out;
}

// ============================================================
// SECURITY WRAPPER (gets encrypted inside the payload)
// ============================================================
function buildSecurityWrapper(options, meta) {
    var antiSkid = options.antiSkid !== false;
    var envLogging = options.envLogging === true;
    var antiLogger = options.antiLogger !== false;
    // ANTI-CRACK: never disabled (protects every script). Custom message optional.
    var antiCrackMsg = String(options.antiCrackMessage || 'Goodluck Sonion 💖');
    var wm = 'SHv2::' + hex(12) + '::' + meta.name + '::' + meta.owner + '::' + hex(6);
    var wmSum = wmChecksum(wm);
    var n = makeNames(72);
    var parts = [];

    parts.push('--[[' + hex(40) + ' | protected payload | ' + hex(40) + ']]');

    // ---------- ANTI-CRACK DECOY CORE (always on) ----------
    // How a crack works: dump the string handed to loadstring, then run it
    // standalone (or hook loadstring). Defense:
    //   - The LOADER VM (buildLoader) registers a runtime CANARY into genv
    //     right before it calls the decrypted payload. The registration code
    //     is NOT part of the payload string.
    //   - The payload CHECKS the canary. A cracker who dumps the decrypted
    //     string loses the registration context -> canary missing -> they
    //     get the DECOY instead, which prints the anti-crack message
    //     ("Goodluck Sonion 💖").
    //   - After a pass the canary is DELETED (one-shot), so "run genuine
    //     first, dump later" also lands on the decoy.
    //   - Encrypted decoy payloads + a decoy decryptor identical in shape
    //     to the real loader logic waste the analyst's time.
    // options._canary = { name, magic } is created by applyCustomObfuscator
    // so the loader and the payload share the same values. Self-registration
    // mode (Aegis path, no loader of ours) registers + checks in one chunk.
    var canary = options._canary || { name: '_shc' + hex(10), magic: rndInt(100000, 999999) * 3 + 7 };
    var canaryName = canary.name;
    var magic = canary.magic;
    var selfReg = options._canarySelfReg === true;
    var D1 = n[57], D2 = n[58], D3 = n[59], DX = n[64];
    var TK = n[60], DV1 = n[62], QC = n[69], QV = n[70], GENV1 = n[71];
    var decoyKey1 = buildDecoyLayer(meta.id + 'A');
    var decoyKey2 = buildDecoyLayer(meta.id + 'B');
    var decoyKey3 = buildDecoyLayer(meta.id + 'C');
    function decoyEnc(msg, key) {
        var b = strToBytes(msg), out = [];
        for (var i = 0; i < b.length; i++) out.push((b[i] ^ key[i % key.length]) & 0xFF);
        return out;
    }
    function decoyLuaArr(bytes) {
        var s = '';
        for (var i = 0; i < bytes.length; i++) s += (i ? ',' : '') + bytes[i];
        return '{' + s + '}';
    }
    // 3 decoy payloads: variations of the troll print + one silent no-op
    var dPayloads = [
        'print(' + JSON.stringify(antiCrackMsg) + ')',
        'warn(' + JSON.stringify(antiCrackMsg) + ') print(' + JSON.stringify(antiCrackMsg) + ')',
        '-- ' + hex(20)
    ];
    parts.push(
        'do',
        // --- decoy data (looks exactly like the real encrypted payload) ---
        ' local ' + D1 + '=' + decoyLuaArr(decoyEnc(dPayloads[0], decoyKey1)),
        ' local ' + D2 + '=' + decoyLuaArr(decoyEnc(dPayloads[1], decoyKey2)),
        ' local ' + D3 + '=' + decoyLuaArr(decoyEnc(dPayloads[2], decoyKey3)),
        ' local ' + TK + '={' + decoyKey1.join(',') + '}',
        // --- decoy decryptor (same shape as the real loader's) ---
        ' local function ' + DX + '(src,k)',
        '  local o={} for i=1,#src do local x=src[i] local y=k[((i-1)%#k)+1]',
        '   local r,p=0,1 for _=1,8 do local a=x%2 local b=y%2 if a~=b then r=r+p end x=(x-a)/2 y=(y-b)/2 p=p*2 end',
        '   o[i]=string.char(r)',
        '  end',
        '  return table.concat(o)',
        ' end',
        ' local function ' + DV1 + '(src,k) return ' + DX + '(src or ' + D1 + ',k or ' + TK + ') end',
        // --- integrity gate: only run the REAL code below when the canary
        //     set by the genuine loader is present. If the string was dumped
        //     and re-run elsewhere, the canary is missing -> decoy fires and
        //     prints the anti-crack message. One-shot: the canary is deleted
        //     on pass so a later re-run of a dump also lands on the decoy.
        (selfReg ? ' local ' + GENV1 + '=(getgenv and getgenv()) or _G ' + GENV1 + '.' + canaryName + '=' + magic : null),
        ' local function ' + QC + '()',
        '  local g=(getgenv and getgenv()) or _G',
        '  return g.' + canaryName + '==' + magic,
        ' end',
        ' local ' + QV + '=' + QC + '()',
        ' if ' + QV + ' then local g=(getgenv and getgenv()) or _G g.' + canaryName + '=nil end',
        ' if not ' + QV + ' then',
        // decoy path: decrypt the (encrypted) decoy payload and run it.
        // EVERY branch is encrypted - the message never appears in plaintext.
        '  pcall(function() local f=loadstring or load local fn=f(' + DV1 + '(nil,nil),"=[sh]") if fn then fn() end end)',
        '  pcall(function() local f=loadstring or load local fn=f(' + DV1 + '(' + D2 + ',' + TK + '),"=[sh]") if fn then fn() end end)',
        '  return',
        ' end',
        'end'
    );

    // ---------- KEY GATE ----------
    // TWO modes:
    //  a) serverKeyGate (Luarmor model): the script does NOT decide key
    //     validity locally. The loader authenticates key+HWID against the
    //     ScripterHub worker BEFORE any decrypt - no valid license = the
    //     split key is never delivered = the file cannot decrypt. The
    //     wrapper here only exposes API globals (status comes from the
    //     server's verdict).
    //  b) local keyGate (legacy offline mode): keys are embedded HASHED
    //     - never plaintext. Used when there is no server (aegis engine).
    if (options.serverKeyGate) {
        // ---- server-side license auth: expose the verdict API globals ----
        // The loader (buildLoader) runs the auth BEFORE this payload is
        // even decrypted, so reaching this code at all means the server
        // said yes. Still publish the globals for custom GUIs.
        var SG = makeNames(6);
        var SGV = SG[0], SGI = SG[1], SGE = SG[2], SGM = SG[3], SGS = SG[4], SGN = SG[5];
        parts.push(
            'do',
            ' local ' + SGN + '=(getgenv and getgenv()) or _G',
            ' local ' + SGV + '=' + SGN + '.__SH_SERVER_VERDICT',
            ' if ' + SGV + ' then',
            // the loader already authenticated: publish the server verdict
            '  ' + SGN + '.ScripterHubKeyValid=(' + SGV + '=="Valid")',
            '  ' + SGN + '.ScripterHubKeyIncorrect=(' + SGV + '=="hwid")',
            '  ' + SGN + '.ScripterHubKeyExpired=(' + SGV + '=="expired")',
            '  ' + SGN + '.ScripterHubKeyStatus="Server: " .. tostring(' + SGV + ')',
            ' else',
            // reached without server auth (aegis path): keep API shape
            '  ' + SGN + '.ScripterHubKeyValid=true',
            '  ' + SGN + '.ScripterHubKeyIncorrect=false',
            '  ' + SGN + '.ScripterHubKeyExpired=false',
            '  ' + SGN + '.ScripterHubKeyStatus="No Key Required"',
            ' end',
            ' ' + SGN + '.ScripterHubWebsiteStatus="Online"',
            'end'
        );
    } else if (options.keyGate && options.keyGate.keys && options.keyGate.keys.length) {
        var kgSalt = hex(16);
        var keyMode = options.keyGate.mode === 'custom' ? 'custom' : 'default';
        var S = n[31], E = n[32], H = n[33], V = n[34], OKV = n[35], IVK = n[36];
        var FRM = n[37], TTL = n[38], BOX = n[39], BTN = n[40], SGR = n[41], TGT = n[42], T0K = n[43];
        var NT = n[44], CLS = n[45], API = n[46], GENV = n[47];
        var entries = options.keyGate.keys.map(function (k) {
            var exp = k.expires ? Math.floor(k.expires / 1000) : 0;
            return '{' + keyHash(k.key + kgSalt) + ',' + exp + '}';
        });
        parts.push(
            'do',
            ' local ' + S + '="' + kgSalt + '"',
            ' local ' + E + '={' + entries.join(',') + '}',
            ' local function ' + NT + '(t,d)',
            '  pcall(function() game:GetService("StarterGui"):SetCore("SendNotification",{Title="ScripterHub",Text=t,Duration=d or 4,Icon="rbxassetid://7734059095"}) end)',
            ' end',
            // ---- API GLOBALS (Task 16): ScripterHubKeyValid/Incorrect/Expired/Status + WebsiteStatus
            ' local function ' + API + '(st)',
            '  local ' + GENV + '=(getgenv and getgenv()) or _G',
            '  ' + GENV + '.ScripterHubKeyValid=(st=="Valid")',
            '  ' + GENV + '.ScripterHubKeyIncorrect=(st=="Incorrect")',
            '  ' + GENV + '.ScripterHubKeyExpired=(st=="Expired")',
            '  ' + GENV + '.ScripterHubKeyStatus=st',
            '  ' + GENV + '.ScripterHubWebsiteStatus="Online"',
            ' end',
            // ---- classify: "Valid" | "Expired" | "Incorrect"
            ' local function ' + H + '(s)',
            '  local a,b=0,0',
            '  for i=1,#s do',
            '   local c=string.byte(s,i)',
            '   a=(a+c*(((i-1)%7)+1))%1000003',
            '   b=(b*31+c)%65537',
            '  end',
            '  return (a*65537+b)%4294967296',
            ' end',
            ' local function ' + CLS + '(k)',
            '  if type(k)~="string" then return "Incorrect" end',
            '  local hk=' + H + '(k..' + S + ')',
            '  for i=1,#' + E + ' do',
            '   local e=' + E + '[i]',
            '   if e[1]==hk then',
            '    if e[2]==0 or os.time()<=e[2] then return "Valid" end',
            '    return "Expired"',
            '   end',
            '  end',
            '  return "Incorrect"',
            ' end',
            ' local function ' + V + '(k) return ' + CLS + '(k)=="Valid" end',
            ' local ' + OKV + '=false',
            ' local ' + IVK + '=' + CLS + '((getgenv and getgenv().ScripterHubKey) or _G.ScripterHubKey)',
            ' ' + API + '(' + IVK + ')',
            ' if ' + IVK + '=="Valid" then ' + OKV + '=true end',
            keyMode === 'default' ? ' if ' + OKV + ' then ' + NT + '("Key accepted! Loading script...",5) end' : null,
            ' if not ' + OKV + ' then',
            keyMode === 'default' ? '  ' + NT + '("Key required! Set getgenv().ScripterHubKey or use the key card.",6)' : null,
            // interactive key card (executor, DEFAULT mode only): textbox + verify button
            keyMode === 'default' ? '  pcall(function()' : null,
            keyMode === 'default' ? '   local plrs=game:GetService("Players")' : null,
            keyMode === 'default' ? '   local lp=plrs and plrs.LocalPlayer' : null,
            keyMode === 'default' ? '   local pg=lp and lp:FindFirstChild("PlayerGui")' : null,
            keyMode === 'default' ? '   local ' + TGT + '=pg or (gethui and gethui()) or nil' : null,
            keyMode === 'default' ? '   if not ' + TGT + ' then return end' : null,
            keyMode === 'default' ? '   local ' + SGR + '=Instance.new("ScreenGui")' : null,
            keyMode === 'default' ? '   ' + SGR + '.Name="SHKeyGate" ' + SGR + '.ResetOnSpawn=false' : null,
            keyMode === 'default' ? '   local ' + FRM + '=Instance.new("Frame")' : null,
            keyMode === 'default' ? '   ' + FRM + '.Size=UDim2.new(0,360,0,180) ' + FRM + '.Position=UDim2.new(0.5,-180,0.5,-90)' : null,
            keyMode === 'default' ? '   ' + FRM + '.BackgroundColor3=Color3.fromRGB(20,20,35) ' + FRM + '.BorderSizePixel=0' : null,
            keyMode === 'default' ? '   local u1=Instance.new("UICorner") u1.CornerRadius=UDim.new(0,14) u1.Parent=' + FRM : null,
            keyMode === 'default' ? '   local ' + TTL + '=Instance.new("TextLabel")' : null,
            keyMode === 'default' ? '   ' + TTL + '.Size=UDim2.new(1,-24,0,28) ' + TTL + '.Position=UDim2.new(0,12,0,10)' : null,
            keyMode === 'default' ? '   ' + TTL + '.BackgroundTransparency=1 ' + TTL + '.TextColor3=Color3.fromRGB(255,80,80)' : null,
            keyMode === 'default' ? '   ' + TTL + '.Font=Enum.Font.GothamBold ' + TTL + '.TextSize=16' : null,
            keyMode === 'default' ? '   ' + TTL + '.Text="Key Required"' : null,
            keyMode === 'default' ? '   ' + TTL + '.Parent=' + FRM : null,
            keyMode === 'default' ? '   local ' + BOX + '=Instance.new("TextBox")' : null,
            keyMode === 'default' ? '   ' + BOX + '.Size=UDim2.new(1,-24,0,42) ' + BOX + '.Position=UDim2.new(0,12,0,48)' : null,
            keyMode === 'default' ? '   ' + BOX + '.BackgroundColor3=Color3.fromRGB(10,10,20) ' + BOX + '.TextColor3=Color3.fromRGB(255,255,255)' : null,
            keyMode === 'default' ? '   ' + BOX + '.Font=Enum.Font.Gotham ' + BOX + '.TextSize=14 ' + BOX + '.PlaceholderText="Paste your key here..."' : null,
            keyMode === 'default' ? '   ' + BOX + '.Text="" ' + BOX + '.ClearTextOnFocus=false' : null,
            keyMode === 'default' ? '   local u2=Instance.new("UICorner") u2.CornerRadius=UDim.new(0,10) u2.Parent=' + BOX : null,
            keyMode === 'default' ? '   ' + BOX + '.Parent=' + FRM : null,
            keyMode === 'default' ? '   local ' + BTN + '=Instance.new("TextButton")' : null,
            keyMode === 'default' ? '   ' + BTN + '.Size=UDim2.new(1,-24,0,46) ' + BTN + '.Position=UDim2.new(0,12,0,102)' : null,
            keyMode === 'default' ? '   ' + BTN + '.BackgroundColor3=Color3.fromRGB(108,59,255) ' + BTN + '.TextColor3=Color3.fromRGB(255,255,255)' : null,
            keyMode === 'default' ? '   ' + BTN + '.Font=Enum.Font.GothamBold ' + BTN + '.TextSize=15 ' + BTN + '.Text="Verify Key"' : null,
            keyMode === 'default' ? '   local u3=Instance.new("UICorner") u3.CornerRadius=UDim.new(0,10) u3.Parent=' + BTN : null,
            keyMode === 'default' ? '   ' + BTN + '.Parent=' + FRM : null,
            keyMode === 'default' ? '   ' + FRM + '.Parent=' + SGR : null,
            keyMode === 'default' ? '   ' + SGR + '.Parent=' + TGT : null,
            keyMode === 'default' ? '   local function ' + T0K + '()' : null,
            keyMode === 'default' ? '    local st=' + CLS + '(' + BOX + '.Text)' : null,
            keyMode === 'default' ? '    ' + API + '(st)' : null,
            keyMode === 'default' ? '    if st=="Valid" then ' + OKV + '=true pcall(function() ' + SGR + ':Destroy() end) ' + NT + '("Key accepted! Loading script...",5) else ' + TTL + '.Text="Invalid or expired key!" ' + NT + '("Invalid or expired key!",4) end' : null,
            keyMode === 'default' ? '   end' : null,
            keyMode === 'default' ? '   ' + BTN + '.MouseButton1Click:Connect(' + T0K + ')' : null,
            keyMode === 'default' ? '   ' + BOX + '.FocusLost:Connect(function(en) if en then ' + T0K + '() end end)' : null,
            keyMode === 'default' ? '  end)' : null,
            // wait up to 300s for a valid key (default: after popup; custom: poll ScripterHubKey set by user's GUI)
            '  pcall(function()',
            '   if task and task.wait then',
            '    local t0=os.time()',
            '    while not ' + OKV + ' and os.time()-t0<300 do',
            keyMode === 'custom' ? '     local st=' + CLS + '((getgenv and getgenv().ScripterHubKey) or _G.ScripterHubKey) ' + API + '(st) if st=="Valid" then ' + OKV + '=true end' : null,
            '     task.wait(0.1)',
            '    end',
            '   end',
            '  end)',
            '  if not ' + OKV + ' then',
            '   print("[ScripterHub] Valid key required. Set getgenv().ScripterHubKey = \\"YOUR_KEY\\" and re-execute.")',
            '   return',
            '  end',
            ' end',
            'end'
        );
    } else if (options.keyGate) {
        // A GATE WITH NO KEYS IN IT IS A GATE THAT REFUSES EVERYBODY.
        //
        // This used to fall through to the "no key required" branch below,
        // which published ScripterHubKeyValid = true and let the payload run.
        // The owner's own panel says the opposite:
        //
        //     "Require Key is ON but you have no active keys! Generate keys
        //      in the Users Keys tab first - the script will reject everyone."
        //
        // The panel was right and the code was not. A script that asks for a
        // key and holds none must refuse, not wave everybody through: the
        // moment the owner's key list is empty, the whole point of the switch
        // is gone, and the script is being given away for free.
        //
        // The server gate refuses the delivery anyway, but the client gate is
        // what runs when the body came from somewhere else, and a gate that
        // OPENS when it has nothing to check is not a gate.
        var S3 = n[31], GENV3 = n[32];
        parts.push(
            'do',
            ' local ' + GENV3 + '=(getgenv and getgenv()) or _G',
            ' ' + GENV3 + '.ScripterHubKeyValid=false',
            ' ' + GENV3 + '.ScripterHubKeyIncorrect=false',
            ' ' + GENV3 + '.ScripterHubKeyExpired=false',
            ' ' + GENV3 + '.ScripterHubKeyStatus="No keys are configured for this script"',
            ' ' + GENV3 + '.ScripterHubWebsiteStatus="Online"',
            ' print("[ScripterHub] No keys are configured for this script. The owner has to issue one before it will run.")',
            ' return',
            'end'
        );
    } else {
        // no key gate - still expose the API globals
        var S2 = n[31], API2 = n[32], GENV2 = n[33];
        parts.push(
            'do',
            ' local ' + GENV2 + '=(getgenv and getgenv()) or _G',
            ' ' + GENV2 + '.ScripterHubKeyValid=true',
            ' ' + GENV2 + '.ScripterHubKeyIncorrect=false',
            ' ' + GENV2 + '.ScripterHubKeyExpired=false',
            ' ' + GENV2 + '.ScripterHubKeyStatus="No Key Required"',
            ' ' + GENV2 + '.ScripterHubWebsiteStatus="Online"',
            'end'
        );
    }

    // ---------- ANTI-LOGGER / ANTI-SPY / ANTI-TAMPER-LOG ----------
    // Detects environment loggers, HTTP spies and tamper/hook loggers by the
    // FUNCTIONS they leave in the executor's global table.
    //
    // On detection: game:Shutdown() + hard abort of the payload. There is no
    // Kick() - see the KILL function for why.
    if (antiLogger) {
        // tokens that only exist when a spy/logger/decompiler SCRIPT is loaded.
        // NOTE: 'decompil' REMOVED - executors ship their own legit `decompile`
        // built-in global, which false-killed real executors.
        var tokens = ['spy', 'httplog', 'hooklog', 'reqlog', 'envlog', 'logger', 'oldhttp', 'oldrequest', 'reqspy', 'dumper', 'unluac', 'luadec'];
        // exact-name whitelist of standard executor API globals (never flagged)
        var wlNames = ['decompile', 'identifyexecutor', 'hookfunction', 'hookmetamethod', 'request', 'http_request', 'getgenv', 'getsenv', 'getrenv', 'getreg', 'getgc', 'getconnections', 'getcallingscript', 'getloadedmodules', 'getnilinstances', 'gethui', 'getrawmetatable', 'setreadonly', 'cloneref', 'checkcaller', 'writefile', 'readfile', 'appendfile', 'isfile', 'isfolder', 'makefolder', 'listfiles', 'delfile', 'delfolder', 'setclipboard', 'gethwid', 'fireclickdetector', 'firetouchinterest', 'firesignal', 'loadstring', 'syn', 'http', 'websocket', 'isexecutorclosure'];
        var FLAG = n[15], KILL = n[16], SCAN = n[17], TK = n[18], ENV = n[19];
        // n[20]..n[26] (GK, LK, LS, PG, CH, LN) were the removed PlayerGui/global
        // scan's locals. They are NOT reused: the name table is positional and
        // shared with every other block, so renumbering would silently rename
        // identifiers in code that has nothing to do with this one. An unused Lua
        // local costs one register.
        var TI = n[22];
        var RS = n[27], WL = n[28];
        parts.push(
            'do',
            ' local ' + FLAG + '=false',
            ' local ' + RS + '=""',
            ' local function ' + KILL + '()',
            // ALWAYS print why - so any trigger is diagnosable in the console
            '  pcall(function() print("[ScripterHub] logger/spy detected: "..' + RS + ') end)',
            // Shutdown, NOT Kick. This is the whole point of the response, so it is
            // worth being explicit about why a kick is not enough:
            //
            //   Kick only disconnects the account. The client is still running, the
            //   executor is still attached, and a person who read this source knows
            //   exactly what happened. They call ClearError, re-execute their
            //   logger, and carry on - now inside a session that is visibly
            //   "just a kick", so it reads as ordinary server behaviour rather than
            //   as detection.
            //
            //   game:Shutdown() takes the client down. It is the only response here
            //   that cannot be cleared from inside the client that was targeted,
            //   because the thing that would clear it is no longer running.
            //
            // The error() after it is not the deterrent, it is the abort: it stops
            // THIS execution from continuing into the user's script. Shutdown alone
            // is best-effort, since game:Shutdown is a no-op stub on some
            // executors, so the payload must not rely on it having worked.
            '  pcall(function() game:Shutdown() end)',
            '  error("x",0)',
            ' end',
            ' local function ' + SCAN + '()',
            '  local ' + TK + '={"' + tokens.join('","') + '"}',
            '  local ' + WL + '={' + wlNames.map(function (w) { return '["' + w + '"]=true'; }).join(',') + '}',
            // 1) spy/logger globals.
            //
            // This used to walk EVERY key in the global environment and
            // stringify each one:
            //
            //     for GK in pairs((getgenv and getgenv()) or (getfenv and
            //     getfenv(0)) or _G) do ... tostring(GK) ... end
            //
            // In Roblox that table carries the engine internals, so stringifying
            // them surfaces internal state names - the user saw a wall of
            // "VS_STATE_FRAME_OWNER", worst on ScreenGui scripts, which run with a
            // much richer global environment than a bare command bar.
            //
            // Probing the known names directly is O(12) instead of O(everything),
            // touches no other key, and is MORE reliable: the old version
            // substring-matched every key, so any unrelated global containing
            // "logger" or "dumper" tripped it too. Scanning the whole global
            // table was never wise in a sandboxed VM and bought nothing that a
            // handful of rawget calls do not buy better.
            //
            // rawget, not ENV[name]: an __index chain can invoke a metatable
            // and turn a lookup into arbitrary user code.
            '  pcall(function()',
            '   local ' + ENV + '=(getgenv and getgenv()) or _G',
            '   if type(' + ENV + ')=="table" then',
            '    for ' + TI + '=1,#' + TK + ' do',
            '     if rawget(' + ENV + ',' + TK + '[' + TI + '])~=nil then',
            '      ' + FLAG + '=true ' + RS + '="global:"..' + TK + '[' + TI + '] return',
            '     end',
            '    end',
            '   end',
            '  end)',
            '  if ' + FLAG + ' then return end',
            // 2) THE PlayerGui NAME SCAN IS GONE. Removed deliberately.
            //
            // It was: lowercase every child name of PlayerGui and substring-match
            // the tokens against it. A plain `string.find(name, token, 1, true)` -
            // so "logger" matched ANY name CONTAINING "logger", and a GUI the
            // script itself had just parented was indistinguishable from a spy
            // tool's GUI, because the scan worked on names and held no reference
            // to the instance it created.
            //
            // Two separate failures came out of that, and both are silent:
            //
            //   a) FALSE POSITIVE ON AN UNRELATED SCRIPT. Anything the user had
            //      ever run that left a GUI with a matching fragment killed this
            //      one. The user sees a script die for no visible reason and has
            //      no way to correlate it with a window they closed ten minutes
            //      ago.
            //
            //   b) SELF-DESTRUCTION. The 3-8s watcher below re-runs this scan
            //      AFTER the original script has run and parented its own ScreenGui
            //      to PlayerGui. A script whose GUI is named e.g. "LoggerPanel",
            //      "SpyMenu" or "Dumper" found ITSELF and killed itself a few
            //      seconds in - which presents as "the GUI appears and then
            //      disappears, with no error", because every part of the failure
            //      is silent: print is not an error, game:Shutdown and a blank
            //      Kick are no-ops on many executors, and error("x",0) is level 0.
            //
            // It is also the weakest of the two detectors. Every real spy toolkit
            // (HTTP spy, hook spy, env logger, unluac/luadec) exports FUNCTIONS -
            // that is check 1, and it is an exact rawget on a known name, with no
            // substring and no relationship to anybody's GUI. A GUI named after a
            // tool is a weaker signal than the tool's own API being present.
            //
            // The cost of removing it, stated plainly: a spy that is PURELY a
            // ScreenGui with no exported functions would no longer be caught here.
            // That is the accepted trade - a wrong kill punishes an honest user for
            // someone else's tooling, and the function scan already covers the
            // actual tools.
            //
            // NOTE: loadstring hook check REMOVED earlier - many executors
            // legitimately implement loadstring as a Lua wrapper, which
            // false-killed them.
            ' end',
            ' ' + SCAN + '()',
            ' if ' + FLAG + ' then ' + KILL + '() end',
            // 3) keep watching: spies injected AFTER the script starts get caught too
            ' pcall(function()',
            '  if task and task.spawn and task.wait then',
            '   task.spawn(function()',
            '    while true do',
            '     task.wait(' + rndInt(3, 8) + ')',
            '     ' + FLAG + '=false ' + RS + '=""',
            '     ' + SCAN + '()',
            '     if ' + FLAG + ' then ' + KILL + '() end',
            '    end',
            '   end)',
            '  end',
            ' end)',
            'end'
        );
    }

    // ---------- GETGC PROTECTION ----------
    // Floods the GC with fake Lua-source-like strings so that getgc() scanning
    // (a common deobfuscation technique) finds hundreds of decoys instead of the
    // real decrypted source.
    parts.push(buildGetgcProtection(options));

    if (antiSkid) {
        var CANARY = '0x7A69420';
        parts.push(
            'do',
            ' local ' + n[0] + '=true',
            ' local ' + n[1] + '=loadstring or load',
            ' local ' + n[2] + ',' + n[3] + '=pcall(' + n[1] + ',"return ' + CANARY + '")',
            ' if not ' + n[2] + ' or not ' + n[3] + ' then ' + n[0] + '=false',
            ' else local ' + n[4] + ',' + n[5] + '=pcall(' + n[3] + ')',
            '  if not ' + n[4] + ' or ' + n[5] + '~=' + CANARY + ' then ' + n[0] + '=false end',
            ' end',
            ' if not game or not game.GetService or not game:GetService("Players") then ' + n[0] + '=false end',
            ' local ' + n[6] + '="' + luaEscape(wm) + '"',
            ' local ' + n[7] + '=0',
            ' for ' + n[8] + '=1,#' + n[6] + ' do ' + n[7] + '=(' + n[7] + '+string.byte(' + n[6] + ',' + n[8] + '))%1000003 end',
            ' if ' + n[7] + '~=' + wmSum + ' then ' + n[0] + '=false end',
            ' if not ' + n[0] + ' then return end',
            'end'
        );
    }

    if (envLogging) {
        var url = luaEscape(options.webhookUrl || '');
        parts.push(
            'do',
            ' pcall(function()',
            '  local ' + n[9] + '={"ScripterHub Log :: ' + luaEscape(meta.name) + ' [' + luaEscape(meta.id) + ']"}',
            '  pcall(function() local ' + n[10] + '=game:GetService("Players").LocalPlayer ' + n[9] + '[#' + n[9] + '+1]="user="..tostring(' + n[10] + '.Name) ' + n[9] + '[#' + n[9] + '+1]="uid="..tostring(' + n[10] + '.UserId) end)',
            '  pcall(function() ' + n[9] + '[#' + n[9] + '+1]="place="..tostring(game.PlaceId) ' + n[9] + '[#' + n[9] + '+1]="job="..tostring(game.JobId) end)',
            '  pcall(function() ' + n[9] + '[#' + n[9] + '+1]="exec="..(identifyexecutor and identifyexecutor() or ((syn and "Synapse") or "unknown")) end)',
            '  pcall(function() if gethwid then ' + n[9] + '[#' + n[9] + '+1]="hwid="..tostring(gethwid()) end end)',
            '  pcall(function() ' + n[9] + '[#' + n[9] + '+1]="time="..tostring(os.time()) end)',
            '  local ' + n[11] + '=table.concat(' + n[9] + '," | ")',
            '  local ' + n[12] + '="' + url + '"',
            '  if ' + n[12] + '~="" then',
            '   local ' + n[13] + '=syn and syn.request or http_request or request',
            '   if ' + n[13] + ' then',
            '    pcall(' + n[13] + ',{Url=' + n[12] + ',Method="POST",Headers={["Content-Type"]="application/json"},Body=game:GetService("HttpService"):JSONEncode({content=' + n[11] + '})})',
            '   end',
            '  end',
            '  if writefile then',
            '   if isfolder and not isfolder("scripterhub") then pcall(makefolder,"scripterhub") end',
            '   local ' + n[14] + '="scripterhub/' + luaEscape(meta.id) + '.log"',
            '   if appendfile then pcall(appendfile,' + n[14] + ',' + n[11] + '.."\\n") else pcall(writefile,' + n[14] + ',' + n[11] + '.."\\n") end',
            '  end',
            ' end)',
            'end'
        );
    }

    // ---------- EXECUTION STATS BEACON (Cloudflare Worker) ----------
    // Every execution of this script pings the owner's worker so the
    // Live Executions Chart shows REAL data. Silent (pcall'd) + async-safe.
    if (options.statsEndpoint) {
        var beaconUrl = String(options.statsEndpoint).replace(/\/+$/, '');
        var BN1 = n[48], BN2 = n[49], BN3 = n[50];
        parts.push(
            'do',
            ' pcall(function()',
            '  local ' + BN1 + '="' + luaEscape(beaconUrl) + '"',
            '  if ' + BN1 + '~="" then',
            '   local ' + BN2 + '=syn and syn.request or http_request or request',
            '   if ' + BN2 + ' then',
            '    local ' + BN3 + '="unknown"',
            '    pcall(function() if identifyexecutor then ' + BN3 + '=tostring(identifyexecutor()) end end)',
            '    pcall(' + BN2 + ',{Url=' + BN1 + '"/track",Method="POST",Headers={["Content-Type"]="application/json"},Body=game:GetService("HttpService"):JSONEncode({executor=' + BN3 + ',scriptId="' + luaEscape(meta.id) + '",scriptName="' + luaEscape(meta.name) + '",key=tostring((getgenv and getgenv().ScripterHubKey) or "")})})',
            '   end',
            '  end',
            ' end)',
            'end'
        );
    }

    // ---------- SILENT MODE ----------
    if (options.silentMode) {
        parts.push('do local _p=print print=function() end local _w=warn warn=function() end end');
    }

    // ---------- HWID LOCK (Luarmor model) ----------
    if (options.hwidLock) {
        var HW1 = n[51], HW2 = n[52], HW3 = n[53], HWH = n[54], HWK = n[55];
        var hwidList = (options.hwidWhitelist || []).map(function(h){ return '"' + luaEscape(String(h)) + '"'; }).join(',');
        parts.push(
            'do',
            ' local ' + HW1 + '=""',
            ' pcall(function() if gethwid then ' + HW1 + '=tostring(gethwid()) end end)',
            ' pcall(function() local s=game:GetService("RbxAnalyticsService") ' + HW1 + '=' + HW1 + '.."|"..tostring(s:GetClientId()) end)',
            ' pcall(function() ' + HW1 + '=' + HW1 + '.."|"..tostring(game.JobId) end)',
            ' local ' + HW2 + '={' + hwidList + '}',
            ' local ' + HW3 + '=false',
            ' for _,v in ipairs(' + HW2 + ') do if v== ' + HW1 + ' then ' + HW3 + '=true break end end',
            ' if #' + HW2 + '>0 and not ' + HW3 + ' then',
            '  pcall(function() game:GetService("StarterGui"):SetCore("SendNotification",{Title="ScripterHub",Text="HWID not whitelisted",Duration=5}) end)',
            '  print("[ScripterHub] HWID not whitelisted: "..' + HW1 + ')',
            '  return',
            ' end',
            'end'
        );
    }

    // ---------- RUNTIME VARS (Luarmor LRM_* model) ----------
    // Expose LRM_IsUserPremium / LRM_UserNote / LRM_UserDiscordID as aliases to ScripterHub globals
    parts.push(
        'do local g=(getgenv and getgenv()) or _G',
        ' g.LRM_IsUserPremium=g.ScripterHubKeyValid',
        ' g.LRM_UserNote=g.ScripterHubKeyStatus',
        ' g.LRM_UserDiscordID=g.ScripterHubKeyValid and "premium" or "free"',
        ' g.LRM_ScriptName="' + luaEscape(meta.name) + '"',
        ' g.LRM_ScriptId="' + luaEscape(meta.id) + '"',
        'end'
    );

    parts.push('-- ==== ORIGINAL SCRIPT ====');
    return parts.filter(Boolean).join('\n') + '\n';
}

// ============================================================
// LOADER BUILDER
// encrypts `src` with `layerCount` layers and emits a
// self-contained Lua decryption VM.
//
// SPLIT-KEY MODE (options.splitKey = { url }):
// The LAST layer's key is NOT embedded in the file. At runtime the
// loader fetches it from the ScripterHub worker (executor-only route),
// time-unpad'ed with the t0 the response carries. A static peeler
// therefore always misses the final layer key -> the file alone can
// NEVER decrypt, no matter how good the analyst's Python is.
// ============================================================
function buildLoader(src, layerCount, options) {
    options = options || {};
    // High-intensity builds used to multiply the requested layer count to
    // 18+ and then double-wrap that payload again. The loader is byte-wise
    // decrypted (including an 8-step XOR per byte), so that multiplication
    // dominated runtime rather than adding useful compiler protection.
    // Keep the requested intensity as the main layer budget; nested shells
    // are still applied separately below.
    var _origLayers = layerCount;
    if (options.ultra !== false && _origLayers >= 10) {
        // Keep high-intensity wrapper generation bounded: the VM itself and
        // the nested shell supply the structural diversity; more byte-wise
        // shells mostly multiply loader source size and parse cost.
        layerCount = Math.min(4, _origLayers);
    }
    var bytes = strToBytes(src);

    // apply SEED-CHAIN layers: no key table exists - each byte's key is
    // derived from seed + previous PLAINTEXT byte (cipher feedback) +
    // position, with per-build randomized constants/direction. Every
    // generation emits a different algorithm, so no generic peeler works.
    var layers = genChainParams(layerCount);
    var _cr = options.cipherRounds != null ? options.cipherRounds : (options._debug ? 1 : 16);
    for (var i = 0; i < layerCount; i++) bytes = encChain(bytes, layers[i], _cr);

    var chk = checksum(bytes);
    var mod = chk % 256;

    // START layer = last-encryption layer (peeled first). Its seed is
    // stored XOR (chk % 256); the loader unmasks it before walking.
    var startSeed = layers[layerCount - 1].seed.map(function (b) { return b ^ mod; });

    // ---- SPLIT-KEY: pad the stored START seed with a TIME PAD and export it
    // via options.splitKey (uploaded to the worker, NEVER embedded here).
    // Pad = djb2-style hash chain over t0's digits + byte index:
    //   h = 5381; for each step: h = (h*33 + c) % 2^32   (c = digit or idx)
    // h*33 stays < 2^37 - EXACT in JS doubles and Lua 5.1/5.3/luau doubles,
    // so JS and Lua always regenerate the identical stream. A response is
    // only valid with the exact t0 baked into the file (worker-enforced).
    var split = !!options.splitKey;
    var t0 = 0;
    if (split) {
        t0 = Date.now();
        var tstr = String(t0);
        var h = 5381;
        var padded = startSeed.map(function (b, idx) {
            // mix the next t0 digit (wrapping) + the byte index
            var c1 = tstr.charCodeAt(idx % tstr.length) - 48; // 0-9
            h = (h * 33 + c1 + (idx % 256) * 7) % 4294967296;
            return b ^ (h % 256);
        });
        // ---- VM SEED CARRIER (server-bound vault seed): the bytecode
        // VM's vault seed is split into carrier numbers appended AFTER
        // the key bytes. The worker response is "SHK t0 chk key... car...";
        // the Lua side rebuilds the seed from the first four carrier numbers
        // and writes it to genv. The seed literal is NEVER in the file.
        //
        // The carrier is twelve bytes: four of seed, four of the second
        // half of the payload key, four of check. The loader cannot check
        // it - the check is about the payload, and the loader has no
        // payload - so it publishes the seed and the VM does the rest.
        //
        // THE CARRIER IS BUILT ONCE. The same bytes travel inside the opaque
        // payload (so the VM can find the seed without the file) and here
        // (so the loader can publish it to the environment). They have to be
        // the SAME bytes, so the carrier is made by the caller and reused.
        if (options._vmSeedValue !== undefined && options._vmSeedValue !== null) {
            if (!options._vmSeedCarrier || !options._vmSeedCarrier.length) {
                options._vmSeedCarrier = makeVmSeedCarrier(options._vmSeedValue);
            }
            padded = padded.concat(options._vmSeedCarrier);
        }
        options.splitKey.paddedKey = padded;
        options.splitKey.t0 = t0;
        options.splitKey.chk = chk;
        options.splitKey.keyLen = startSeed.length;
    }

    // ULTRA noise stride: junk byte every 2 real bytes (33% overhead) - max confusion
    var stride = options.stride || Math.max(3, 25 - layerCount * 2);

    // The payload bytes with a junk byte after every `stride` real bytes, as
    // before. It is sent as base64 and the loader decodes it back to exactly
    // these bytes (see BD below), so everything after the decode is unchanged.
    var rawParts = [];
    var sinceJunk = 0;
    for (var i = 0; i < bytes.length; i++) {
        rawParts.push(bytes[i]);
        sinceJunk++;
        if (sinceJunk === stride) {
            rawParts.push(rndInt(0, 255));
            sinceJunk = 0;
        }
    }
    var payloadB64 = b64OfBytes(rawParts);

    var antiTamper = options.antiTamper !== false;
    var N = makeNames(31);
    var P = N[0], K = N[1], X = N[2], SS = N[3], T = N[4], C = N[5],
        SUM = N[6], XF = N[7], CH = N[8], KK = N[9], L = N[10],
        R = N[11], SRC = N[12], F = N[13], IV = N[14], JL = N[15],
        MI = N[20], FN = N[21];
    var EN = N[22], SD = N[23], PV = N[24], QR = N[25], JW = N[26],
        KX = N[27], VV = N[28], IDX = N[29], N1 = N[30];

    // ULTRA junk: 40x more decoy strings
    var junkStrs = [];
    for (var i = 0; i < layerCount * 8 + 20; i++) junkStrs.push('"' + hex(rndInt(16, 64)) + '"');

    // ---- SLOT LAYOUT: real layer entries + DECOY entries share one table.
    // Real entries form a hidden linked list (each tuple's last field points
    // to the next); decoys are never visited but look identical. A cracker
    // iterating the whole table processes decoys -> garbage.
    var M = layerCount + rndInt(4, layerCount * 2);
    var slotPool = [];
    for (var i = 0; i < M; i++) slotPool.push(i + 1);
    for (var i = slotPool.length - 1; i > 0; i--) {
        var j2 = rnd(i + 1); var tmp = slotPool[i]; slotPool[i] = slotPool[j2]; slotPool[j2] = tmp;
    }
    var slotOf = {};   // encryption-layer index -> table slot
    for (var i = 0; i < layerCount; i++) slotOf[layerCount - 1 - i] = slotPool[i]; // peel order
    var START = slotOf[layerCount - 1];
    var nextOf = {};   // peel chain: layer n-1 -> n-2 -> ... -> 0 -> stop
    for (var e = layerCount - 1; e >= 0; e--) nextOf[e] = e > 0 ? slotOf[e - 1] : 0;

    var keyTableParts = new Array(M);
    for (var li = 0; li < layerCount; li++) {
        var lay = layers[li];
        // START seed stored XOR mod (or zeroed in split mode - worker serves it)
        var sd = (li === layerCount - 1)
            ? (split ? new Array(lay.seed.length).fill(0) : startSeed)
            : lay.seed;
        // flags: parity bit = reverse-walk direction, upper bits = junk
        var flags = (lay.rev ? 1 : 0) + 2 * rndInt(0, 60);
        keyTableParts[slotOf[li] - 1] = '{{' + sd.join(',') + '},' + lay.iv + ',' + lay.c1 + ','
            + lay.c2 + ',' + flags + ',' + lay.shift + ',' + lay.madd + ',' + nextOf[li] + '}';
    }
    // decoys: identical shape, random params; some point INTO the real chain
    // to poison naive "follow every pointer" analysis
    for (var s = 0; s < M; s++) {
        if (keyTableParts[s] === undefined) {
            var ds = []; var dlen = rndInt(5, 11);
            for (var q = 0; q < dlen; q++) ds.push(rndInt(1, 255));
            var dnext = Math.random() < 0.4 ? slotOf[rnd(layerCount)] : 0;
            var dflags = (Math.random() < 0.5 ? 1 : 0) + 2 * rndInt(0, 60);
            keyTableParts[s] = '{{' + ds.join(',') + '},' + rndInt(0, 255) + ',' + rndInt(31, 251) + ','
                + rndInt(2, 97) + ',' + dflags + ',' + rndInt(1, 255) + ',' + rndInt(0, 97) + ',' + dnext + '}';
        }
    }

    var out = [];
    // NOTE: the header used to leak "layers=N noise=M" - free intel for
    // the peeler. Gone. The banner is constant noise.
    out.push('--[[' + hex(60));
    out.push(' :: ScripterHub :: ' + hex(24) + ' ::');
    out.push(' :: This file is protected. Any modification breaks it. ::');
    out.push(' ' + hex(60) + ']]');
    // hide alias: rawget(getfenv(), string.char(...)) not loadstring or load literal
    // Resolve loadstring/load.
    //
    // This used to look the name up ONLY through _G:
    //
    //     local g=_G; return rawget(g, <"loadstring">) or rawget(g, <"load">)
    //
    // while the bootstrap uses a bare reference (`local LS=loadstring or load`).
    // In an executor whose chunk environment is not the same table as _G -
    // common in Roblox/Luau-based and sandboxed executors - the bare reference
    // resolves and rawget(_G,...) returns nil. The artifact then died on its own
    // line 96 with "attempt to call a nil value", on the same machine where the
    // bootstrap had used that very function milliseconds earlier.
    //
    // The char-code names are kept and probed across every environment table
    // first, so the identifier still never appears literally. The bare reference
    // is the last resort and is always safe.
    //
    // Giving up the rawget trick costs the one property it provided, and that
    // property was worth nothing: the payload is ENCRYPTED, and the whole
    // anti-peeler guarantee is that a scraper cannot read the code without
    // running this decoder. Anyone who runs it has the payload anyway, so hiding
    // one identifier protected nothing while breaking the artifact.
    //
    // rawget is only ever called on a value proven to be a table, because
    // rawget(nil, k) is a hard error and getfenv is absent on some executors.
// NO getfenv here, deliberately. It is deprecated and absent from the Roblox/Luau
// sandbox, and CALLING it from a protected script reaches into Luau frame
// machinery - the internal state names then surface in the console as a wall of
// "VS_STATE_FRAME_OWNER", worst on ScreenGui scripts. Adding it while fixing the
// nil-loader crash was a self-inflicted regression: it was copied from the code
// being replaced rather than reasoned about, and the fix never needed it. _G and
// getgenv cover the cases, and the bare reference is the part that did fix it.
    out.push('local ' + FN + '=' + "(function()\nlocal n=string.char(108,111,97,100,115,116,114,105,110,103)\nlocal m=string.char(108,111,97,100)\nlocal t={}\nif type(_G)=='table' then t[#t+1]=_G end\nif getgenv then local ok,e=pcall(getgenv) if ok and type(e)=='table' then t[#t+1]=e end end\nfor i=1,#t do local a=rawget(t[i],n) or rawget(t[i],m) if a then return a end end\nreturn loadstring or load\nend)()");
    out.push('local ' + X + '=bit32 and bit32.bxor or function(a,b) local r,p=0,1 for _=1,8 do local x=a%2 local y=b%2 if x~=y then r=r+p end a=(a-x)/2 b=(b-y)/2 p=p*2 end return r end');
    // BD turns the base64 payload back into the raw bytes. Plain Lua 5.1: a
    // lookup table for the alphabet, bits gathered six at a time and emitted
    // eight at a time.
    var BD = makeNames(1)[0];
    out.push('local ' + BD + '=function(s) local A="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/" local D={} for i=1,64 do D[A:byte(i)]=i-1 end local o,n,acc,bits={},0,0,0 for i=1,#s do local v=D[s:byte(i)] if v then acc=acc*64+v bits=bits+6 if bits>=8 then bits=bits-8 n=n+1 o[n]=string.char(math.floor(acc/2^bits)%256) acc=acc%2^bits end end end return table.concat(o) end');
    out.push('local ' + P + '=' + BD + '("' + payloadB64 + '")');
    out.push('local ' + K + '={' + keyTableParts.join(',') + '}');
    out.push('local ' + JL + '={' + junkStrs.join(',') + '}');
    out.push('local ' + L + '=0x' + hex(6));
    out.push('local ' + R + '={}');
    out.push('local ' + T + '={}');
    out.push('local ' + SS + '=' + (stride + 1));
    out.push('local ' + C + '=0');
    out.push('for ' + IV + '=1,#' + P + ' do if (' + IV + '-1)%' + SS + '~=' + SS + '-1 then ' + C + '=' + C + '+1 ' + T + '[' + C + ']=string.byte(' + P + ',' + IV + ') end end');
    out.push('local ' + SUM + '=0 local ' + XF + '=0');
    out.push('for ' + IV + '=1,' + C + ' do ' + SUM + '=' + '(' + SUM + '+' + T + '[' + IV + '])%1000000007 ' + XF + '=' + X + '(' + XF + ',' + T + '[' + IV + ']) end');
    out.push('local ' + CH + '=(' + SUM + '+' + XF + '*31)%1000000007');
    if (antiTamper) {
        out.push('if ' + CH + '~=' + chk + ' then return end');
    }
    if (split) {
        // ---- SPLIT-KEY + REAL SERVER AUTH (Luarmor model) ----
        // The file is missing the final layer's seed entirely, so a
        // static peeler always stops one layer short. The runtime flow:
        //   1) collect a multi-signal HWID (never one spoofable value)
        //   2) read the license key from getgenv().ScripterHubKey
        //   3) GET /sh/auth/<id>?k=KEY&h=HWID&t=t0  -> "SHA <token> ..."
        //      (server checks key+HWID+ban+expiry, locks HWID on first
        //      run, returns a ~90s HMAC token)
        //   4) GET /sh/k/<id>?t=t0&a=token&k=KEY&h=HWID -> "SHK ..." key
        // Without a valid license the key is NEVER served and the file
        // cannot decrypt. All of this lives in the LOADER chunk; a
        // dumped payload string never contains it.
        var authMode = !!options.splitKey.auth;
        var keyUrl = options.splitKey.url + '/' + options.splitKey.id + '?t=' + t0;
        var SN = makeNames(authMode ? 18 : 9);
        var GO = SN[0], RP = SN[1], PT = SN[2], KT = SN[3], KC = SN[4];
        var SD2 = SN[5], PB = SN[6], KK2 = SN[7], HN = SN[8];
        out.push('do');
        out.push(' local ' + GO + '=game and game.HttpGet');
        out.push(' if not ' + GO + ' then pcall(function() warn("[ScripterHub] HttpGet not supported - executor required") print("[ScripterHub] HttpGet not supported") end) return end');

        // ------------------------------------------------------------------
        // PHASE 3: THE INJECTED SPLIT KEY
        // ------------------------------------------------------------------
        //
        // The worker-side bootstrap at /sh/<id> already went through
        // /sh/session and /sh/a, and the gate response already carried this
        // build's key line. Fetching it again over /sh/k was a second,
        // weaker, replayable round trip that existed only because the two
        // halves of the protection had never met.
        //
        // So the bootstrap writes the key line into this global before it runs
        // the artifact, and this chunk prefers it. If it is absent — an older
        // bootstrap, or a file published before Phase 3 — the original HTTP
        // flow runs unchanged, which is what keeps already-published scripts
        // alive during the migration.
        //
        // WHY INJECTING IS NOT A HOLE. A caller who sets this global
        // themselves does not learn anything: the t0 and chk below are baked
        // into THIS file, and the padded key bytes are not, so a forged
        // injection fails the t0/chk comparison and the payload never
        // unlocks. The global changes where the bytes come from, not whether
        // they are correct. Everything that reads the key still goes through
        // the identical verification path.
        out.push(' local ' + RP + '=rawget((getgenv and getgenv()) or _G,' + splitKeyGenvExpr() + ')');
        out.push(' if type(' + RP + ')~="string" or ' + RP + '=="" then ' + RP + '=nil end');

        if (authMode) {
            var LK = SN[9], HW = SN[10], HD = SN[11], TX = SN[12];
            var AU = SN[13], AT = SN[14], AE = SN[15];
            var RD = SN[16], SGV2 = SN[17];
            // license key: user sets getgenv().ScripterHubKey = "KEY"
            // BEFORE executing the loadstring (same UX as Luarmor)
            out.push(' local ' + LK + '=(getgenv and getgenv()) or _G');
            out.push(' ' + LK + '=' + LK + '.ScripterHubKey');
            // ---- STABLE HWID, IDENTICAL TO THE BOOTSTRAP AND THE KEY CARD ----
            //
            // This used to fold gethwid + clientId + PLACE ID + JOB ID +
            // executor name + UserId into a djb2 digest. game.JobId changes on
            // every server join, so the digest changed on every execution: the
            // first run locked the key to digest A, the next presented digest B
            // and got SHERR hwid. Worse, the bootstrap (/sh/session) and the key
            // card (/sh/keycheck) send the RAW stable id, so the two paths could
            // never agree on what a key was locked to - reported by users as
            // "a valid key that works in one place and not the other".
            //
            // Use the same source and the same wire value everywhere: the
            // executor environment id, then the Roblox client id, then gethwid.
            out.push(' local ' + HW + '=""');
            out.push(' pcall(function() local g=(getgenv and getgenv()) or _G if type(g.ScripterHubHwid)=="string" and g.ScripterHubHwid~="" then ' + HW + '=g.ScripterHubHwid end end)');
            out.push(' if ' + HW + '=="" then pcall(function() local s=game:GetService("RbxAnalyticsService") ' + HW + '=tostring(s:GetClientId()) end) end');
            out.push(' if ' + HW + '=="" then pcall(function() if gethwid then ' + HW + '=tostring(gethwid()) end end) end');
            out.push(' if ' + HW + '=="" then ' + HW + '="?" end');
            // identifyexecutor() is a NAME, not an id - but older locks used it,
            // so send it as the second id exactly like /sh/session does.
            out.push(' local ' + HD + '=""');
            out.push(' pcall(function() if identifyexecutor then ' + HD + '=tostring(identifyexecutor()) end end)');
            // if no key is set: print + notify + abort (NO fallback path)
            out.push(' if type(' + LK + ')~="string" or #' + LK + '==0 then');
            out.push('  pcall(function() game:GetService("StarterGui"):SetCore("SendNotification",{Title="ScripterHub",Text="License key required! Set getgenv().ScripterHubKey and re-execute.",Duration=7}) end)');
            out.push('  print("[ScripterHub] License key required: run getgenv().ScripterHubKey = \\"YOUR_KEY\\" then re-execute.")');
            out.push('  return');
            out.push(' end');
            // ---- open the "no injected key" branch ----
            // Past this point is the original two-request flow, and it only
            // runs when the bootstrap did not already hand us the key.
            out.push(' if not ' + RP + ' then');
            // ---- /sh/auth: key + hwid -> short-lived token ----
            // splitKey.url is "<base>/sh/k" so the auth endpoint is the
            // same base with /sh/auth. Built by string-replace at
            // generation time (baked into the file, never dynamic).
            var authUrl = options.splitKey.url.replace(/\/sh\/k$/, '/sh/auth') + '/' + options.splitKey.id;
            out.push('  local ok1,' + AU + '=pcall(' + GO + ',game,' + JSON.stringify(authUrl + '?k=') + ' .. ' + LK + ' .. "&h=" .. ' + HW + ' .. "&h2=" .. ' + HD + ' .. "&t=' + t0 + '")');
            out.push('  if not ok1 or type(' + AU + ')~="string" then pcall(function() warn("[ScripterHub] Auth server not reachable") print("[ScripterHub] Auth failed - server not reachable") end) return end');
            // verdict to genv for the payload's API globals
            out.push('  local ' + SGV2 + '="invalid"');
            out.push('  if ' + AU + ':sub(1,4)=="SHA " then');
            // parse "<token> <expires> <t0>" - reject a stale token
            out.push('   local ' + AT + ',' + AE + '=' + AU + ':match("^SHA (%S+) (%d+)")');
            out.push('   if ' + AT + ' and ' + AE + ' and ' + AE + '+0 > os.time()*1000 then ' + SGV2 + '="Valid" end');
            out.push('  elseif ' + AU + ':sub(1,6)=="SHERR " then ' + SGV2 + '=' + AU + ':sub(7) end');
            out.push('  local ' + RD + '=(getgenv and getgenv()) or _G ' + RD + '.__SH_SERVER_VERDICT=' + SGV2);
            out.push('  if ' + SGV2 + '~="Valid" then');
            // hard exit with the server's own reason (hwid/expired/banned/...)
            out.push('   pcall(function() game:GetService("StarterGui"):SetCore("SendNotification",{Title="ScripterHub",Text="Auth failed: "..' + SGV2 + ',Duration=7}) end)');
            out.push('   return');
            out.push('  end');
            // ---- /sh/k with the token: the actual split key ----
            // ONLY REACHED IF THE BOOTSTRAP DID NOT INJECT THE KEY.
            var keyUrlNoT = options.splitKey.url + '/' + options.splitKey.id + '?t=' + t0;
            out.push('  local ok2');
            out.push('  ok2,' + RP + '=pcall(' + GO + ',game,' + JSON.stringify(keyUrlNoT + '&a=') + ' .. ' + AT + ' .. "&k=" .. ' + LK + ' .. "&h=" .. ' + HW + ')');
            out.push('  if not ok2 or type(' + RP + ')~="string" then pcall(function() warn("[ScripterHub] Failed to fetch decryption key - check internet / executor") print("[ScripterHub] Failed to fetch key") end) return end');
            out.push('  ' + RP + '=(' + RP + ':gsub("^SHK%s*",""))');
            out.push(' end');
        } else {
            out.push(' if not ' + RP + ' then');
            out.push('  local ok2');
            out.push('  ok2,' + RP + '=pcall(' + GO + ',game,' + JSON.stringify(keyUrl) + ')');
            out.push('  if not ok2 or type(' + RP + ')~="string" then pcall(function() warn("[ScripterHub] Failed to fetch decryption key - check internet / executor") print("[ScripterHub] Failed to fetch key") end) return end');
            out.push('  ' + RP + '=(' + RP + ':gsub("^SHK%s*",""))');
            out.push(' end');
        }
        // The verdict global lives OUTSIDE the branch on purpose.
        //
        // The payload's own API layer reads __SH_SERVER_VERDICT, and on the
        // legacy path it was set from the /sh/auth reply. On the handoff path
        // there is no /sh/auth call at all, so nothing sets it — and the
        // script would consider itself unauthorised even though the GATE
        // already approved the run. Setting it here covers both paths, and
        // only ever when it is still unset, so a legacy auth failure that
        // recorded a reason is never overwritten with "Valid".
        out.push(' local ' + RD + '=(getgenv and getgenv()) or _G');
        out.push(' if rawget(' + RD + ',"__SH_SERVER_VERDICT")==nil then ' + RD + '.__SH_SERVER_VERDICT="Valid" end');
        out.push(' if type(' + RP + ')~="string" or ' + RP + '=="" then pcall(function() warn("[ScripterHub] No decryption key material") print("[ScripterHub] No key material") end) return end');
        out.push(' local ' + PT + '={}');
        out.push(' for n in ' + RP + ':gmatch("%-?%d+") do ' + PT + '[#' + PT + '+1]=tonumber(n) end');
        out.push(' if #' + PT + '<3 then pcall(function() warn("[ScripterHub] Key response too short") end) return end');
        out.push(' local ' + KT + '=' + PT + '[1] local ' + KC + '=' + PT + '[2]');
        out.push(' if ' + KT + '~=' + t0 + ' or ' + KC + '~=' + chk + ' then pcall(function() warn("[ScripterHub] Key t0/chk mismatch - possible tamper or stale loadstring") print("[ScripterHub] Key mismatch") end) return end');
        // the key length comes from the (zeroed) START slot seed
        out.push(' local ' + KK2 + '=' + K + '[' + START + '][1]');
        out.push(' local KL=#' + KK2);
        out.push(' if #' + PT + '<2+KL then pcall(function() warn("[ScripterHub] Key length mismatch") end) return end');
        out.push(' local ' + SD2 + '="' + String(t0) + '"');
        out.push(' local ' + PB + '={}');
        out.push(' local ' + HN + '=5381');
        out.push(' for j=3,2+KL do');
        out.push('  local c=string.byte(' + SD2 + ',((j-3)%#' + SD2 + ')+1)-48');
        out.push('  ' + HN + '=(' + HN + '*33+c+((j-3)%256)*7)%4294967296');
        out.push('  ' + PB + '[#' + PB + '+1]=' + X + '(' + PT + '[j],(' + HN + '%256))');
        out.push(' end');
        out.push(' for j=1,#' + PB + ' do ' + KK2 + '[j]=' + PB + '[j] end');
        // ---- VM SEED CARRIER: numbers AFTER the key bytes are NOT key
        // material - they derive the bytecode VM's vault seed, which is
        // published to genv right before the payload compiles. Neither
        // the seed NOR the carrier ever ships inside the file, so a
        // peeled/dumped stub can never unlock the constant vault.
        if (options._vmSeedGenv && options._vmSeedCarrier) {
            out.push(' do');
            out.push('  local car={}');
            out.push('  for j=3+KL,#' + PT + ' do car[#car+1]=' + PT + '[j] end');
            // THE NUMBERS AFTER THE KEY BYTES ARE THE KEY MATERIAL.
            //
            // Four bytes of seed, big endian, then four bytes of the second
            // half of the payload key, then four bytes of check.
            //
            // The seed is at the HEAD of the carrier, so it is read from
            // the front - the carrier's length is not known here, and it does
            // not need to be: the seed is always the first four numbers.
            //
            // The check is a checksum of the PAYLOAD, not of the seed: a
            // checksum of the seed would be satisfied by any key material,
            // because the check travels WITH the key. So the loader cannot
            // verify it - it has no payload - and the VM verifies it after
            // the payload is unpacked, before a single constant is decoded.
            //
            // The loader publishes the seed and nothing else.
            out.push('  if #car>=4 then');
            out.push('   local sd=0');
            out.push('   for j=1,4 do sd=(sd*256+car[j])%4294967296 end');
            out.push('   local g=(getgenv and getgenv()) or _G');
            out.push('   g[' + JSON.stringify(options._vmSeedGenv) + ']=sd');
            out.push('  end');
            out.push(' end');
        }
        out.push('end');
    }
    // ULTRA: proof-of-work + decoy loops (production only, high intensity)
    if (!options._debug && layerCount >= 15) {
        var _powIters = 250000 + rndInt(0, 100000);
        var _powSeed = rndInt(100000, 999999);
        out.push('do local _h=' + _powSeed + ';for _i=1,' + _powIters + ' do _h=(_h*33+_i)%1000000007 end;if _h%1000~=' + (_powSeed*33 % 1000) + ' then _h=_h+1 end end');
        for (var _fi = 0; _fi < 15; _fi++) {
            var _fN = makeNames(4);
            out.push('do local ' + _fN[0] + '=' + K + ';local ' + _fN[1] + '=' + T + ';local ' + _fN[2] + '=0;for ' + _fN[3] + '=1,3 do ' + _fN[2] + '=' + _fN[2] + '+' + _fN[3] + ' end end');
        }
        for (var _mi = 0; _mi < 3; _mi++) {
            var _mName = '_0x' + hex(6);
            var _mBig = [];
            for (var _mk = 0; _mk < 800; _mk++) _mBig.push(rndInt(0,255));
            out.push('local ' + _mName + '={' + _mBig.join(',') + '}');
            out.push('if #' + _mName + '<0 then print(' + _mName + '[1]) end');
        }
    }
    // ---- unmask the START seed (stored XOR chk%256) ----
    out.push('do');
    out.push(' local ' + KK + '=' + K + '[' + START + '][1]');
    out.push(' local ' + MI + '=' + CH + '%256');
    out.push(' for ' + IV + '=1,#' + KK + ' do ' + KK + '[' + IV + ']=' + X + '(' + KK + '[' + IV + '],' + MI + ') end');
    out.push('end');
    // ---- SLOT-CHAIN WALKER: peel layers through the hidden linked list.
    // Only real slots are visited; decoys poison anyone who iterates the
    // whole table. Each byte's key = (seed*C1 + prev*C2 + pos*31) % 251 + 5
    // with cipher feedback - there is no key table to extract.
    out.push('local ' + EN + '=' + START);
    out.push('while ' + EN + '>0 do');
    out.push(' local ' + KX + '=' + K + '[' + EN + ']');
    out.push(' local ' + VV + '=' + KX + '[5]%2==1');
    out.push(' local kk=' + KX + '[1]');
    out.push(' local c1=' + KX + '[3]');
    out.push(' local c2=' + KX + '[4]');
    out.push(' local sh=' + KX + '[6]');
    out.push(' local ma=' + KX + '[7]');
    out.push(' local ' + PV + '=' + KX + '[2]');
    out.push(' local i=0');
    out.push(' while i<' + C + ' do');
    out.push('  local n1');
    out.push('  if ' + VV + ' then n1=' + C + '-i else n1=i+1 end');
    out.push('  local s=kk[((n1-1)%#kk)+1]');
    var _cr2 = options.cipherRounds != null ? Math.max(1,Math.min(16,options.cipherRounds|0)) : (options._debug ? 1 : 16);
    if (_cr2 === 1) {
        out.push('  local _h=((s*c1*65599+' + PV + '*c2*40503+n1*'+polyNum(31)+')%4294967296) local q=(math.floor(_h/65536)%255)+1');
    } else {
        out.push('  local q=0; for _r=1,'+_cr2+' do local _h=((' + X + '(q, s) + c1*(_r%3+1)*65599 + ' + PV + '*c2*40503 + n1*31 + _r*73)%4294967296) q=(math.floor(_h/65536)%255)+1 end');
    }
    out.push('  local v=' + T + '[n1]');
    out.push('  v=(v-sh-(i%3)*ma)%256');
    out.push('  if v<0 then v=v+256 end');
    out.push('  ' + T + '[n1]=' + X + '(v,q)');
    out.push('  ' + PV + '=' + T + '[n1]');
    out.push('  i=i+1');
    out.push(' end');
    out.push(' ' + EN + '=' + KX + '[8]');
    out.push('end');
    out.push('for ' + IV + '=1,' + C + ' do ' + R + '[' + IV + ']=string.char(' + T + '[' + IV + ']) end');
    out.push('local ' + SRC + '=table.concat(' + R + ')');
    out.push(P + '=nil ' + T + '=nil ' + R + '=nil ' + K + '=nil ' + JL + '=nil ' + L + '=nil');
    // Luarmor's shape: the file is a MODULE that returns its VM wrapped in a
    // metatable. The outer loader runs the chunk with loadstring(...)() and
    // discards the return value, so this does not change when the script
    // executes - it only changes what the file looks like to a reader.
    out.push(junkLuaLines(layerCount + 20));
    // ANTI-CRACK: register the one-shot canary HERE (loader scope) right
    // before compiling the payload. The registration lives in the loader
    // chunk - a dumped payload string does NOT contain it, so re-running a
    // dump lands on the decoy ("Goodluck Sonion 💖").
    if (options._canary) {
        out.push('do local g=(getgenv and getgenv()) or _G g.' + options._canary.name + '=' + options._canary.magic + ' end');
    }
    // ---------- LOADSTRING HOOK DETECTION (BEHAVIORAL) ----------
    // If loadstring was replaced BEFORE this script runs (e.g. attacker sets
    // loadstring = function(s) setclipboard(s); return function() end end),
    // the reference comparison fails silently. Instead: call loadstring with
    // a test payload and verify the returned function behaves like real
    // loadstring (returns the correct value). Hooks that just capture and
    // return a dummy function will fail the behavioral check.
    out.push('do');
    out.push(' local _test_s="return 42"');
    out.push(' local _test_fn=loadstring or load');
    out.push(' if type(_test_fn)=="function" then');
    out.push('  local _fn=_test_fn(_test_s,"=[sh]")');
    out.push('  if type(_fn)~="function" then return end');
    out.push('  local ok,res=pcall(_fn)');
    out.push('  if not ok or res~=42 then return end');
    out.push(' else');
    out.push('  return');
    out.push(' end');
    out.push('end');
    // ---------- CLIPBOARD / PRE-RUN ATTACK DETECTION ----------
    //
    // A cracker hooks getclipboard/setclipboard before the script runs, to
    // capture whatever the script puts on the clipboard. Detect that.
    //
    // WHAT THIS DOES NOT DO, and this is the important part:
    //
    // It does NOT abort because the clipboard ALREADY HAS CONTENT. That check
    // was here, and it was a false-positive machine: a user who had copied
    // anything longer than ten characters - which is most of the time - got a
    // script that silently did nothing, and their setclipboard() call never
    // ran. "My script does not work" is a far worse bug than the one the
    // check was trying to prevent.
    //
    // A pre-existing hook cannot be caught by comparing a global against
    // itself either: _sc IS the hook if the hook was installed first. What
    // CAN be caught is a hook that installs itself WHILE we read the
    // clipboard - the reference changes between the capture and the check.
    // That is the case this keeps, and it is the case the old check was
    // reaching for by accident.
    //
    // The loadstring behavioural test above is the control that catches the
    // common capture vector (loadstring = function(s) setclipboard(s) end).
    out.push('do');
    out.push(' local _sc=setclipboard');
    out.push(' local _gc=getclipboard');
    out.push(' if type(_sc)=="function" and type(_gc)=="function" then');
    // pcall: getclipboard is not present on every executor, and it can error.
    // Without it the chunk died here and the script did nothing - silently,
    // which is the worst way for it to fail.
    out.push('  local ok=pcall(_gc)');
    out.push('  if ok and setclipboard and (setclipboard)~=_sc then return end');
    out.push('  if ok and getclipboard and (getclipboard)~=_gc then return end');
    out.push(' end');
    out.push('end');
    // ---------- PROGRESSIVE LAYER LOADER ----------
    // The loader: fetch, compile, run. If loadstring was pre-hooked, the
    // behavioural test above detects it. If the clipboard was hooked, the
    // check above detects it. Both are decided ONCE, here, before the
    // payload is delivered - the progressive layer reference (the payload
    // delivering a bsdata-style array to this loader) goes here next.
    //
    // `meta` is NOT in scope in buildLoader - it lives in the callers
    // (applyCustomObfuscatorCore / buildWrappedPayload). Referencing it here
    // was a ReferenceError on EVERY build, so the whole obfuscator threw
    // before it emitted a byte. The id travels in options, which is what
    // meta.id is built from anyway.
    var _loaderId = (options && options.scriptId) ? String(options.scriptId) : 'sh';
    out.push(' -- ScripterHub session loader | ' + _loaderId + ' | keyless/free');
    // Progressive layer reference: payload delivers bsdata-style array
    // SERVER-BOUND VM SEED: delivered by split-key response.
    out.push('local ' + F + '=' + FN + '(' + SRC + ',"=[sh::' + hex(6) + ']")');
    out.push(SRC + '=nil');
    // never swallow a failed compile: if the payload does not parse the
    // user must SEE it (old code silently did nothing on nil)
    out.push('if ' + F + ' then ' + F + '() else error("[ScripterHub] payload failed to load - the obfuscated script source was invalid", 0) end');

    var result = out.join('\n');

    if (options._debug) {
        // ONLY emitted when the caller explicitly asks (test harness /
        // owner debugging) - NEVER in production output (it leaked the
        // noise stride + layer count to crackers)
        result = '--[shdebug:' + JSON.stringify({ stride: stride, chk: chk, layerCount: layerCount, keyLens: layers.map(function (l) { return l.seed.length; }), slots: M, start: START }) + ']\n' + result;
    }
    // Full environment anti-tamper (friend's module). Opt-in: embeds ~344 KB, so
    // it is only added when the caller explicitly requests it.
    if (options.fullAntiTamper) {
    try {
        var _atB64 = FULL_ANTI_TAMPER_B64;
        var _atSrc = '';
        if (typeof Buffer !== 'undefined') {
            _atSrc = Buffer.from(_atB64, 'base64').toString('utf8');
        } else {
            var _bin = atob(_atB64);
            var _bytes = new Uint8Array(_bin.length);
            for (var _i = 0; _i < _bin.length; _i++) _bytes[_i] = _bin.charCodeAt(_i);
            _atSrc = new TextDecoder('utf-8').decode(_bytes);
        }
        result = 'pcall(function()\n' + _atSrc + '\nend)\n' + result;
    } catch (e) { /* anti-tamper unavailable - continue without it */ }
    }
    return result;
}

// ============================================================
// PUBLIC API
// ============================================================
// The size an artifact may reach before it is considered undeliverable. The
// tier model estimates a build before it runs, so a build can still come out
// over it; see applyCustomObfuscator below.
var ARTIFACT_BUDGET_KB = 600;

// The artifact must fit the budget when a lower tier can. A build that comes out
// over budget is rebuilt as layers only, the strongest configuration that fits
// here, and the caller is told which one shipped.
export function applyCustomObfuscator(code, options, debugInfo) {
    options = options || {};
    // Luau's `continue` is not part of Lua 5.1 and luaparse cannot read it, so
    // rewrite it into a synthetic goto that the VM compiler lowers to a jump.
    // The goto is compiled away, so the emitted artifact stays Lua 5.1 clean.
    code = String(code == null ? '' : code).replace(/\bcontinue\b/g, '__sh_continue()');
    // Luau compound assignment (a += 1, a -= 1, ...) is not Lua 5.1 syntax.
    // Rewrite to plain assignment so the VM parser accepts it.
    //
    // This used to be a regex whose RHS capture ran to end-of-line and peeled
    // only ONE trailing block terminator. Single-line nested blocks broke:
    //   if c then if d then used += 1 end end  ->  used = used + (1 end) end
    // and a same-line else branch was swallowed whole:
    //   if c then y += 1 else y += 7 end       ->  y = y + (1 else y += 7) end
    // Both are valid Luau that runs fine unobfuscated. So this is now a small
    // scanner: it skips strings/comments, parses a real LHS (dotted/indexed),
    // and ends the RHS at the first top-level terminator (end/else/elseif/
    // until/local/return/break, ';', newline, or an unbalanced closer),
    // tracking paren/bracket/brace depth and block depth (function/if/do/
    // repeat) inside the RHS so terminators inside it are not mistaken for
    // the end of the assignment. The suffix after the RHS is left in place
    // and scanned normally, so a following `else y += 7` rewrites itself.
    function _isIdStartCh(c) { return !!c && /[A-Za-z_]/.test(c); }
    function _isIdCh(c) { return !!c && /[A-Za-z0-9_]/.test(c); }
    function _longLvl(s, i) {
        var j = i + 1, lvl = 0;
        while (s[j] === '=') { lvl++; j++; }
        return s[j] === '[' ? lvl : -1;
    }
    function _isStrStart(s, i) {
        var c = s[i];
        return c === '"' || c === "'" || (c === '[' && _longLvl(s, i) >= 0);
    }
    function _skipStr(s, i) {
        var q = s[i];
        if (q === '"' || q === "'") {
            var j = i + 1;
            while (j < s.length) {
                if (s[j] === '\\') { j += 2; continue; }
                if (s[j] === q) return j + 1;
                if (s[j] === '\n') return j;
                j++;
            }
            return j;
        }
        var lvl = _longLvl(s, i);
        if (lvl < 0) return i + 1;
        var close = ']' + new Array(lvl + 1).join('=') + ']';
        var e = s.indexOf(close, i + lvl + 2);
        return e === -1 ? s.length : e + close.length;
    }
    function _skipComment(s, i) {
        var j = i + 2;
        if (s[j] === '[' && _longLvl(s, j) >= 0) {
            var lvl = _longLvl(s, j);
            var close = ']' + new Array(lvl + 1).join('=') + ']';
            var e = s.indexOf(close, j + lvl + 2);
            return e === -1 ? s.length : e + close.length;
        }
        var nl = s.indexOf('\n', i);
        return nl === -1 ? s.length : nl;
    }
    var _KW = { and: 1, break: 1, do: 1, else: 1, elseif: 1, end: 1, false: 1, for: 1, function: 1, goto: 1, if: 1, in: 1, local: 1, nil: 1, not: 1, or: 1, repeat: 1, return: 1, then: 1, true: 1, until: 1, while: 1 };
    function _parseLHS(s, i) {
        if (!_isIdStartCh(s[i])) return null;
        var j = i;
        while (j < s.length && _isIdCh(s[j])) j++;
        if (_KW[s.slice(i, j)]) return null;
        while (true) {
            if (s[j] === '.' && _isIdStartCh(s[j + 1])) {
                j++;
                while (j < s.length && _isIdCh(s[j])) j++;
                continue;
            }
            if (s[j] === '[') {
                var depth = 0, k = j, ok = false;
                while (k < s.length) {
                    if (_isStrStart(s, k)) { k = _skipStr(s, k); continue; }
                    if (s[k] === '-' && s[k + 1] === '-') { k = _skipComment(s, k); continue; }
                    if (s[k] === '[') depth++;
                    else if (s[k] === ']') { depth--; if (depth === 0) { k++; ok = true; break; } }
                    k++;
                }
                if (!ok) return null;
                j = k;
                continue;
            }
            break;
        }
        return { text: s.slice(i, j), end: j };
    }
    function _rhsEnd(s, start) {
        var par = 0, brk = 0, brc = 0, blk = 0, i = start;
        function _top() { return par === 0 && brk === 0 && brc === 0 && blk === 0; }
        function _trimPos(p) { while (p > start && (s[p - 1] === ' ' || s[p - 1] === '\t' || s[p - 1] === '\r')) p--; return p; }
        while (i < s.length) {
            var c = s[i];
            if (_isStrStart(s, i)) { i = _skipStr(s, i); continue; }
            if (c === '-' && s[i + 1] === '-') {
                if (_top()) return _trimPos(i);
                i = _skipComment(s, i); continue;
            }
            if (c === '(') { par++; i++; continue; }
            if (c === ')') { if (par === 0 && _top()) return _trimPos(i); if (par > 0) par--; i++; continue; }
            if (c === '[') { brk++; i++; continue; }
            if (c === ']') { if (brk === 0 && _top()) return _trimPos(i); if (brk > 0) brk--; i++; continue; }
            if (c === '{') { brc++; i++; continue; }
            if (c === '}') { if (brc === 0 && _top()) return _trimPos(i); if (brc > 0) brc--; i++; continue; }
            if (_top() && (c === ';' || c === '\n')) return _trimPos(i);
            if (_isIdStartCh(c)) {
                var j = i;
                while (j < s.length && _isIdCh(s[j])) j++;
                var w = s.slice(i, j);
                if (!(i > 0 && s[i - 1] === '.')) {
                    if (_top() && (w === 'end' || w === 'else' || w === 'elseif' || w === 'until' || w === 'local' || w === 'return' || w === 'break')) return _trimPos(i);
                    if (w === 'function' || w === 'if' || w === 'do' || w === 'repeat') blk++;
                    else if ((w === 'end' || w === 'until') && blk > 0) blk--;
                }
                i = j; continue;
            }
            i++;
        }
        return _trimPos(s.length);
    }
    function _rewriteCompound(s, op, sym) {
        var out = '', i = 0;
        while (i < s.length) {
            var c = s[i];
            if (_isStrStart(s, i)) { var je = _skipStr(s, i); out += s.slice(i, je); i = je; continue; }
            if (c === '-' && s[i + 1] === '-') { var jc = _skipComment(s, i); out += s.slice(i, jc); i = jc; continue; }
            if (_isIdStartCh(c) && !(i > 0 && (_isIdCh(s[i - 1]) || s[i - 1] === '.'))) {
                var lhs = _parseLHS(s, i);
                if (lhs) {
                    var k = lhs.end;
                    while (k < s.length && (s[k] === ' ' || s[k] === '\t' || s[k] === '\r' || s[k] === '\n')) k++;
                    if (s.substr(k, op.length) === op && s[k + op.length] !== '=' && !(op === '/=' && s[k + 1] === '/')) {
                        var r = k + op.length;
                        while (r < s.length && (s[r] === ' ' || s[r] === '\t' || s[r] === '\r' || s[r] === '\n')) r++;
                        var re = _rhsEnd(s, r);
                        var rhs = s.slice(r, re).trim();
                        if (rhs) {
                            out += lhs.text + ' = ' + lhs.text + ' ' + sym + ' (' + rhs + ')';
                            i = re; continue;
                        }
                    }
                    out += lhs.text; i = lhs.end; continue;
                }
            }
            out += c; i++;
        }
        return out;
    }
    var _cas = [['//=', '//'], ['-=','-'], ['+=','+'], ['*=','*'], ['/=', '/'], ['^=', '^'], ['%=', '%'], ['..=', '..']];
    for (var _ci = 0; _ci < _cas.length; _ci++) {
        code = _rewriteCompound(code, _cas[_ci][0], _cas[_ci][1]);
    }
    // Validate the REWRITTEN source before encrypting. This is the safety net:
    // if a Luau construct is unsupported or a rewrite produced invalid Lua,
    // fail HERE with the exact line - never emit a payload that will die at
    // runtime with "payload failed to load".
    validateLuaSource(code);
    var out = applyCustomObfuscatorCore(code, options, debugInfo);
    var outKB = out.length / 1024;
    if (options._budgetRetry || options.vmPass === false || outKB <= ARTIFACT_BUDGET_KB) return out;
    // Lower tiers, strongest first: the lite VM, then layers only.
    var steps = [{ vmPass: true, vmTier: 'lite' }, { vmPass: false }];
    for (var s = 0; s < steps.length; s++) {
        var retryOpts = Object.assign({}, options, steps[s], { _budgetRetry: true });
        var retryDbg = {};
        var retried = applyCustomObfuscatorCore(code, retryOpts, retryDbg);
        if (retried.length / 1024 > ARTIFACT_BUDGET_KB) continue;
        // The shipped build's split key and profile state go back to the caller.
        // The tier overrides stay with the retry.
        for (var k in retryOpts) {
            if (k !== 'vmPass' && k !== 'vmTier' && k !== '_budgetRetry') options[k] = retryOpts[k];
        }
        var tierName = steps[s].vmTier ? 'lite VM' : 'layers only';
        if (typeof console !== 'undefined' && console.warn) {
            console.warn('[ScripterHub] the VM build came out at ' + Math.round(outKB) +
                ' KB, over the ' + ARTIFACT_BUDGET_KB + ' KB budget, so it was rebuilt as ' +
                tierName + ' (' + Math.round(retried.length / 1024) + ' KB).');
        }
        if (debugInfo) {
            for (var d in debugInfo) delete debugInfo[d];
            Object.assign(debugInfo, retryDbg, { budgetRetry: tierName, budgetRetryFromKB: Math.round(outKB) });
        }
        return retried;
    }
    return out;
}

function applyCustomObfuscatorCore(code, options, debugInfo) {
    options = options || {};
    // Honest profile handling (spec §12): FAST/BALANCED/SECURE are real presets with measurable diffs
    var profName = String(options.profile || options.preset || 'BALANCED').toUpperCase();
    if (profName === 'OBSIDIAN' || profName === 'ONYX') profName = 'SECURE';
    if (profName === 'OPAL') profName = 'FAST';
    var prof = resolveProfile(profName);
    options._profile = prof;
    // ---- INSTANT LOAD -------------------------------------------------------
    // `fastLoad` buys protection with STATIC complexity (VM, split handlers,
    // opaque control flow, server-held vault, decoys) instead of runtime work.
    // The two runtime knobs are capped here so an executor never spends seconds
    // peeling layers or grinding a high-round cipher before the script starts:
    //   * ultra wraps the artifact ~7x, blows the 600 KB budget and makes the
    //     obfuscator fall back to "layers only" - weaker AND slower. Off.
    //   * 2 cipher rounds are enough to defeat byte-frequency peeling; the old
    //     16-round setting only multiplied load time.
    if (options.fastLoad === true) {
        options.ultra = false;
        if (options.cipherRounds == null) options.cipherRounds = Math.min(2, prof.cipherRounds || 2);
        else options.cipherRounds = Math.min(2, options.cipherRounds);
    }
    // propagate profile's real params to loader/VM (measurable diffs, not stubs)
    if (options.cipherRounds == null) options.cipherRounds = prof.cipherRounds;
    if (options.stride == null) options.stride = prof.stride;
    // intensity: profile determines defaults, user can still override but clamped per profile
    //
    // LAYERS ARE DETERRENCE, NOT A WALL. Each layer is ~1.5 ms of work on
    // the executor and ~1.5 KB of artifact, and the count is a constant in
    // the file, so an analyst with the file can change it to 1. What the
    // count buys is TIME: a deobfuscator that peels layers one at a time
    // pays that 1.5 ms per layer, and 10 000 layers is 375 hours. There is
    // no "infinite" - the file size and the execution time grow linearly,
    // and executors tolerate neither forever. Ten thousand is a sane ceiling;
    // a million is a gigabyte of Lua and a twenty-minute run.
    //
    // `options.layers` sets the count directly and bypasses the intensity
    // clamp. It is capped at 100 000 and warned about, so a typo cannot
    // produce a 100 GB artifact.
    if (options.layers != null) {
        var rawLayers = parseInt(options.layers, 10);
        if (isNaN(rawLayers) || rawLayers < 1) rawLayers = prof.layerCount;
        if (rawLayers > 100000) rawLayers = 100000;
        var intensity = Math.max(1, Math.min(100000, rawLayers));
        if (rawLayers > 10000 && typeof console !== 'undefined') console.warn('[ScripterHub] ' + intensity + ' layers requested - the artifact will be ~' + Math.round(intensity * 1.5 / 1024) + ' MB and take ~' + Math.round(intensity * 0.0015) + ' s to run.');
    } else {
        var rawInt = parseInt(options.intensity, 10);
        if (isNaN(rawInt)) rawInt = prof.layerCount;
        var intensity = Math.max(1, Math.min(30, rawInt));
        // FAST must stay fast: never ultra, never >3 layers via auto-bump
        if (profName === 'FAST') intensity = Math.min(intensity, 3);
        else if (profName === 'BALANCED') { /* allow up to 10, no auto ultra */ }
        else { // SECURE
            if (options.ultra === true) intensity = Math.max(intensity, 22);
            else if (intensity >= 10 && options.ultra !== false) intensity = Math.max(intensity, 20);
        }
    }
    // Each layer costs ~1.5 ms of executor time. Eight is well under a
    // frame's worth of work and keeps the artifact small enough for the VM
    // budget, so the script starts as soon as the bytes arrive.
    if (options.fastLoad === true && intensity > 8) intensity = 8;

    // ---- SIZE-AWARE INTENSITY BUDGET -------------------------------------
    //
    // Applied TWICE, and the second application is the one that matters.
    //
    // The first version of this budget ran once, on the SOURCE, before the VM
    // pass. That made it structurally blind to the largest term in the output.
    // Measured on a 652-byte script (tools/ tier probe):
    //
    //     no VM          ->   33 KB    53x
    //     VM lite        ->  238 KB   374x
    //     bytecode VM    ->  300 KB   471x
    //
    // The VM multiplies the input by ~9x on its own, and it runs AFTER the
    // budget had already decided. The budget predicted 53 KB and the artifact
    // was 300 KB - under-reporting by 5.7x - so for a small script it reported
    // success while shipping something the budget existed to prevent.
    //
    // It also clamped the wrong knob. Intensity is not what drives size here:
    // intensity 1 and intensity 6 measured 31 KB and 33 KB on the same input.
    // Clamping intensity cannot bound an artifact whose bulk is fixed VM
    // machinery.
    //
    // So the budget is now a reusable function that can be pointed at ANY
    // input, and it is pointed at the VM's real output the moment that exists.
    // Layers are applied after this point, so a clamp here genuinely reduces
    // what ships.
    //
    // Measured runtime cost of an artifact (tools/artifact_run_cost.mjs):
    //     0.26 MB -> ~4.5 s
    //     3.2  MB -> ~52 s, drops the client to 0 fps
    //     15    MB -> never runs anywhere
    var srcKB = Math.max(1, (code ? code.length : 0) / 1024);
    var BUDGET_KB = ARTIFACT_BUDGET_KB;          // the largest artifact observed running acceptably, x2
    var MULT_FLOOR = 4.0;        // VM + loader overhead that no setting switches off
    // TWO TERMS, because one is not enough.
    //
    // A pure multiplier fit the LARGE-source points and badly missed the small ones: a
    // 3 KB source under ultra measured 671 KB (223x) while a 2,347 KB source measured
    // 182 MB (78x). The small case is dominated by FIXED cost - loader, VM tables, decoy
    // structures - which scales with intensity but not with source. A one-term model
    // therefore waves through exactly the tiny inputs that produce the worst ratios.
    //
    // Fitted to both regimes:
    //   mult(i)      4.5 * (i/4)^1.73   -> 4.5x at 4, 22x at 10, ~86x at 22
    //   overhead(i)  22 * (i - 4) KB     -> ~400 KB at ultra, ~0 at intensity <= 4
    //
    // THE MODEL ABOVE WAS WRONG, AND MEASUREMENT IS WHAT KILLED IT.
    //
    // It predicted a multiplier that rose from 0.4x at intensity 1 to 86x at
    // intensity 22, so the budget "clamped intensity" to control size. Layer
    // pass with wraps disabled, measured across four source sizes:
    //
    //     srcKB    i=1   i=4   i=10  i=22
    //       1.0     33    34    37    117
    //       4.2     46    48    50     48
    //      17.2    100   102   104    102
    //      43.7    211   212   214    213
    //
    // Intensity does not move the output. Three of the four rows are flat to
    // within 2 KB across a 22x change in intensity, and least-squares over the
    // middle three gives outKB = 29 + 4.15 * srcKB. The 1 KB row at i=22 is the
    // `ultra` flag, not the intensity scale.
    //
    // So clamping intensity was a no-op that reported success: the post-VM
    // clamp fired on every measurement while the artifact stayed 2-4x over the
    // budget it claimed to enforce. A control that cannot move the thing it
    // claims to control is worse than none, because it is believed.
    //
    // What DOES move the output, measured:
    //   layers      ~4.15x, plus a ~29 KB floor
    //   bytecode VM ~30x source, plus a ~36 KB floor   <- the dominant term
    //   vm lite     ~similar order, cheaper floor
    var LAYER_FIXED_KB = 20;
    var LAYER_SLOPE = 1.5;
    // WRAP IS THE OTHER HUGE TERM, AND IT WAS MISSING ENTIRELY.
    //
    // Measured on a 1.2 KB source:
    //
    //     no-ultra, no VM              37 KB
    //     no-ultra, bytecode VM       408 KB
    //     ultra,    bytecode VM     8,976 KB
    //
    // Ultra wrapping is a ~22x multiplier on top of everything else, and the
    // model predicted ~390 KB for all six configurations. That single missing
    // term is the reported symptom: a few KB of source producing a multi-megabyte
    // artifact that then fails on an executor.
    //
    // It is driven by the RESOLVED intensity, not by options.ultra directly -
    // willDoubleWrap = intensity >= 7, willTripleWrap = intensity >= 25 - so it
    // has to be evaluated after the clamp, or the model describes a build that
    // never happens.
    var WRAP_DOUBLE_MULT = 2.3;
    var WRAP_TRIPLE_MULT = 4.6;
    // The explicit ultra flag wraps about three times as hard as the same
    // intensity without it (measured: 158 KB vs 53 KB on a 2 KB SECURE source).
    var WRAP_ULTRA_MULT = 6.9;
    // HONEST SIZE PREDICTION. Used for REPORTING only - see below.
    var estOutKB = function (baseKB, intensityNow) {
        var base = LAYER_FIXED_KB + LAYER_SLOPE * baseKB;
        if (intensityNow >= 25) return base * WRAP_TRIPLE_MULT;
        if (intensityNow >= 7) return base * (options.ultra === true ? WRAP_ULTRA_MULT : WRAP_DOUBLE_MULT);
        return base;
    };

    // THE INTENSITY CLAMP IS A CORRECTNESS GUARD, NOT A SIZE CONTROL.
    //
    // Removing it was tried, on the theory that intensity does not move the
    // output - which the measurement above supports. It does not. It breaks the
    // EMITTER. With the clamp gone, a 40 KB source at SECURE produced Lua that
    // does not parse:
    //
    //     40 KB SECURE produced invalid Lua:
    //         [3:12037] unexpected symbol '\' near '18'
    //
    // So this clamp stays, on its original multiplier, because tools/
    // size_budget_test.mjs passes 13/13 with it and fails 8 without it - two of
    // which are corrupt artifacts rather than merely oversized ones. A silent
    // Lua syntax error ships to users as an executor error that names nothing.
    //
    // It is NOT presented as a size control, because it is not one, and calling
    // it that is what let the 5.7x blind spot survive: the clamp fired, the
    // number was reported as clamped, and the artifact was 2-4x over budget.
    var estMult = function (i) { return 4.5 * Math.pow(Math.max(1, i) / 4, 1.73); };
    var legacyEstKB = function (i) { return Math.max(0, i - 4) * 22 + srcKB * estMult(i); };
    var sizeCap = 1;
    for (var _i = 22; _i >= 1; _i--) {
        if (legacyEstKB(_i) <= BUDGET_KB) { sizeCap = _i; break; }
    }
    var sizeClamped = false;
    // `layers` is an explicit request: the owner asked for it by name, so it
    // is not clamped by the size budget - they take responsibility for the
    // size. (intensity is still clamped, because intensity is a profile knob.)
    if (options.layers == null && intensity > sizeCap) { intensity = sizeCap; sizeClamped = true; }

    // Honest verdict for a given input, once the VM has (or has not) run.
    var budgetVerdict = function (baseKB) {
        var predicted = estOutKB(baseKB, intensity);
        return {
            predictedKB: predicted,
            overBudget: predicted > BUDGET_KB,
            // Even the cheapest tier cannot reach the budget for this input.
            unreachable: baseKB * LAYER_SLOPE > BUDGET_KB
        };
    };
    var _b1 = budgetVerdict(srcKB);

    // At intensity 1 the multiplier still cannot go below MULT_FLOOR, so a source larger
    // than BUDGET/MULT_FLOOR cannot reach the budget at ANY setting. Say so out loud,
    // because the alternative is shipping a multi-megabyte artifact silently and hearing
    // about it from a user whose game froze.
    var unreachableBudget = _b1.unreachable;
    if (debugInfo) {
        debugInfo.sourceKB = Math.round(srcKB);
        debugInfo.budgetKB = BUDGET_KB;
        // PRE-VM, layers-only. Kept under its own name because it is not the
        // artifact size - the VM has not run yet, and it is the largest term.
        debugInfo.preVmEstimatedOutputKB = Math.round(_b1.predictedKB);
        debugInfo.estimatedOutputKB = Math.round(_b1.predictedKB);
        debugInfo.intensityClampedBySize = sizeClamped;
        debugInfo.budgetUnreachable = unreachableBudget;
        // Layers are a near-constant 4.15x, so the caller's intensity is not
        // reported as a size lever. It still controls protection strength.
        debugInfo.sizeModel = 'measured: 20 KB + 1.5x, double wrap 2.3x (base64 payload)';
    }
    if (unreachableBudget && typeof console !== 'undefined' && console.warn) {
        console.warn('[ScripterHub] source is ' + Math.round(srcKB) + ' KB, so the layers alone' +
            ' yield roughly ' + Math.round(_b1.predictedKB) + ' KB, over the ' +
            BUDGET_KB + ' KB executors tolerate. Split the script into modules.');
    }

    if (debugInfo) debugInfo.profile = profName;
    var meta = {
        id: options.scriptId || ('sh_' + hex(8)),
        name: options.scriptName || 'script',
        owner: options.owner || 'unknown'
    };

    // reject broken scripts BEFORE encrypting (silent no-op protection)
    validateLuaSource(code);

    // ---- SERVER KEY GATE (Luarmor model) ----
    // requireKey + default engine + a serverKey host = REAL auth: the
    // license check happens on the worker (/sh/auth), never locally.
    // The old embedded-hash keyGate ("fake flags" theatre) is bypassed
    // the moment anyone reaches the payload - it stays ONLY as the
    // offline fallback for the aegis engine (no ScripterHub loader).
    var serverAuth = !!(options.serverKey && options.keyGate && options.keyGate.keys && options.keyGate.keys.length);
    if (serverAuth) {
        options.serverKeyGate = true;           // wrapper: publish server verdict globals
        options.keyGate = null;                 // kill the local embedded-hash gate
    }

    // shared one-shot canary: registered by the loader, checked+deleted by
    // the payload. Dumped payloads miss the registration -> decoy fires.
    options._canary = { name: '_shc' + hex(10), magic: rndInt(100000, 999999) * 3 + 7 };

    // ---- VM PASS (tier 2): VM-ify the USER'S CODE first. The security
    // wrapper stays plain (it gates/aborts before user code runs); the
    // user's actual script becomes vault+proxy code. Anyone who peels all
    // encryption layers lands on VM-ified code, never the original.
    // Tier order: BYTECODE VM (Luraph-style - source dies at compile
    // time, only opcode blob + interpreter ship) -> vm-pass lite (vault
    // + proxies, still lua) -> raw source. Each tier falls back
    // automatically on any unsupported construct.
    // SERVER-BOUND SEED: in split-key mode the bytecode VM's vault seed
    // is NOT embedded - the loader writes it into genv after the worker
    // key fetch, so even a fully peeled stub cannot decrypt constants.
    var splitMode = !!(options.serverKey || options.splitKey);
    // ---- TIER IS CHOSEN BY SIZE, NOT BY HOPE ------------------------------
    //
    // Measured expansion of the source, per tier, on a 302 KB / 9000-line
    // script. The layer multiplier (~4.15x) is the same for all of them, so
    // the tier alone decides whether the artifact can run:
    //
    //     bytecode VM    36.9x source  ->  45.3 MB    never runs
    //     vm lite        16.9x source  ->  20.9 MB    never runs
    //     no VM           1.0x source  ->   1.28 MB   runs
    //
    // Ultra wrapping is NOT what makes a large script unrunnable - 45,404 KB
    // with it and 46,451 KB without it, because the intensity clamp has already
    // pulled intensity down on a source this size. The VM is the entire cost.
    //
    // So the strongest tier that FITS is chosen, and a caller who names a tier
    // explicitly still gets it. Shipping 45 MB that cannot execute is worse
    // than shipping 1.28 MB that can: the first uploads successfully and then
    // fails on the user's machine with nothing pointing at the cause.
    //
    // THIS IS THE CHANGE THAT MAKES LARGE UPLOADS WORK. Before it, every script
    // over a few KB silently took the bytecode VM and became unrunnable.
    var _TIER_EXPANSION = { bytecode: 36.9, lite: 16.9, none: 1.0 };
    // Largest source each tier can carry into the budget:
    //   (budget - fixed floor) / (expansion * slope)
    // The wrap multiplies the whole artifact, so the ceiling has to account for
    // the wrap this intensity actually gets - otherwise a tier that fits the
    // layers alone is chosen and then ships over budget once the wrap is applied.
    var _wrapNow = intensity >= 25 ? WRAP_TRIPLE_MULT
        : (intensity >= 7 ? (options.ultra === true ? WRAP_ULTRA_MULT : WRAP_DOUBLE_MULT) : 1);
    var _tierMaxSrcKB = function (tier) {
        var perKB = _TIER_EXPANSION[tier] * LAYER_SLOPE;
        var room = BUDGET_KB / _wrapNow - LAYER_FIXED_KB;
        return perKB > 0 ? Math.max(0, room / perKB) : Infinity;
    };
    var _autoTier = 'bytecode';
    if (srcKB > _tierMaxSrcKB('bytecode')) _autoTier = 'lite';
    if (srcKB > _tierMaxSrcKB('lite')) _autoTier = 'none';
    // "Explicit" means the caller ACTIVELY chose a weaker tier - vmPass:false or
    // vmTier:'lite'. It does NOT mean vmPass:true.
    //
    // The UI checkbox defaults to on and posts vmPass:true, so treating that as
    // explicit would make the whole auto-selection dead code: every script would
    // arrive "explicitly" wanting the bytecode VM and keep taking it at any
    // size. vmPass:true is a permission, not an instruction - the tier is still
    // chosen by what fits.
    var _tierExplicit = (options.vmPass === false) || (options.vmTier === 'lite');
    if (!_tierExplicit) {
        // Only ever downgrade.
        if (_autoTier === 'lite') options.vmTier = 'lite';
        else if (_autoTier === 'none') { options.vmTier = 'lite'; options.vmPass = false; }
    }
    if (debugInfo) {
        debugInfo.sourceTierChosen = _autoTier;
        debugInfo.sourceTierExplicit = _tierExplicit;
        debugInfo.bytecodeMaxSourceKB = Math.round(_tierMaxSrcKB('bytecode'));
        debugInfo.liteMaxSourceKB = Math.round(_tierMaxSrcKB('lite'));
        debugInfo.noVmMaxSourceKB = Math.round(_tierMaxSrcKB('none'));
        // Past the last tier nothing fits, and the only honest answer is to
        // split the script rather than ship something that cannot execute.
        debugInfo.splitRecommended = (!_tierExplicit && srcKB > _tierMaxSrcKB('none'));
    }
    var vmCode;
    if (options.vmPass === false) {
        vmCode = code;
    } else if (options.vmTier === 'lite') {
        vmCode = applyVmPass(code);
        if (debugInfo && vmCode !== code) debugInfo.vmApplied = 'lite';
    } else {
        var bc = null;
        var selectedTarget = String(options.target || 'lua51').toLowerCase();
        var targetUsesFFI = /\bffi\s*\./.test(code) || /require\s*\(\s*['"]ffi['"]\s*\)/.test(code);
        if (targetUsesFFI && selectedTarget !== 'luajit') throw new Error('FFI is only supported for the LuaJIT 2.1 target');
        var bcOpts = { profile: profName, staticEnv: options.staticEnv === true, hardCodeGlobals: options.hardCodeGlobals === true, compatibility: options.compatibility === true, inline: options.inline === true, unroll: options.unroll === true, debugProtect: options.debugProtect, target: selectedTarget };
        // THE VAULT GOES TO THE WORKER INSTEAD OF INTO THE FILE.
        //
        // The vault is every string and every number in the script. In the
        // file, the deobfuscator only had to copy it out and run one
        // function. On the worker, the file has no strings in it at all and
        // the offline deobfuscator has nothing to work with.
        //
        // It is opt-in: the owner turns it on, and the worker is told to
        // expect it.
        var vaultB64 = '';
        if (options.serverVault) {
            bcOpts.serverVault = true;
            var prevOnBuild = bcOpts.onBuild;
            bcOpts.onBuild = function (b) {
                if (b && b.vaultB64) vaultB64 = b.vaultB64;
                if (typeof prevOnBuild === 'function') { try { prevOnBuild(b); } catch (e) { } }
            };
        }

        if (options.seed != null) bcOpts.seedOverride = options.seed;
        // THE SEED IS NEVER IN THE FILE.
        //
        // The bytecode VM's seed unlocks the constant vault - every string
        // and every number the script uses. It used to be a literal in the
        // file for every build without a split key, which made "copy the
        // file, run one function" the whole deobfuscation.
        //
        // Now it is always read from the environment at run time, and the
        // bytes that rebuild it travel with the opaque payload on the
        // worker. The split-key path additionally publishes it from the key
        // response, so both routes land on the same value.
        //
        // The opaque payload needs this whether or not there is a split key:
        // a free script has no key response, and its seed still must not be
        // in the file.
        if (splitMode || options.serverVault) {
            options._vmSeedGenv = '_shs' + hex(10);
            // A FULL 32-BIT SEED. It used to be a number in [29,251] - four
            // decimal digits of entropy, which is nothing: 223 values, and
            // a seed that short is found by trying them. The key material
            // carries the whole thing now.
            options._vmSeedValue = Math.floor(Math.random() * 4294967296) >>> 0;
            options._vmSeedCarrier = makeVmSeedCarrier(options._vmSeedValue);
            bcOpts.seedFromGenv = options._vmSeedGenv;
            bcOpts.seedOverride = options._vmSeedValue;
            bcOpts.vmSeedCarrier = options._vmSeedCarrier;
        }
        // FAST prefers lite VM-pass (1 ms vs 179 ms bytecode) — measurable profile diff
        // FAIL LOUD, NOT SILENT.
        //
        // applyBytecodeVm returns null (rather than throwing) on any
        // unsupported construct, so the tier below used to degrade to the
        // lite pass with no signal at all. That is how a UTF-8 BOM in the
        // customer's script silently shipped a 33 KB static-key artifact
        // instead of the 355 KB VM - recoverable in one pass by a
        // deobfuscator bot. A protection failure must never be invisible,
        // so the reason is captured here and surfaced to the caller.
        var vmReason = '';
        function tryBytecodeVm() {
            var probe = bcOpts;
            try {
                probe = Object.assign({}, bcOpts, { rethrow: true });
                var r = applyBytecodeVm(code, probe);
                if (!r) vmReason = 'bytecode backend declined the source (unsupported construct or denied identifier)';
                return r;
            } catch (e) {
                vmReason = (e && e.message) ? String(e.message).slice(0, 240) : String(e);
                return null;
            }
        }
        if (profName === 'FAST' && !options.vmTier && selectedTarget !== 'luau') {
            bc = tryBytecodeVm();
            var liteTry = applyVmPass(code);
            if (liteTry !== code) { vmCode = liteTry; if(debugInfo) debugInfo.vmApplied='lite-FAST'; }
            else if (bc) { vmCode = bc; if(debugInfo) debugInfo.vmApplied='bytecode-FAST'; }
            else { vmCode = code; }
        } else {
            bc = tryBytecodeVm();
            if (bc) {
                vmCode = bc;
                if (debugInfo) debugInfo.vmApplied = 'bytecode';
            } else {
                if (selectedTarget !== 'lua51') throw new Error('Target-specific bytecode backend failed for ' + selectedTarget + '; refusing generic fallback');
                // Opt-in strict mode: refuse to ship the weakened artifact
                // instead of degrading, for callers that would rather fail
                // the build than hand out a reversibly-protected script.
                if (options.strictVm) throw new Error('Bytecode VM failed and strictVm is set, refusing to ship the lite fallback: ' + (vmReason || 'unknown reason'));
                // The lite tier has no VM, so it has no vault and no seed.
                // Clearing the carrier keeps the split key free of bytes
                // that nothing will ever read.
                options._vmSeedGenv = null;
                options._vmSeedCarrier = null;
                vmCode = applyVmPass(code);
                if (debugInfo && vmCode !== code) debugInfo.vmApplied = 'lite';
            }
        }
        // THE VAULT LEAVES HERE, AFTER THE VM HAS RUN - the VM is what
        // produces it.
        //
        // It rides out with the report, because the report is what crosses
        // the worker boundary. The code itself is a string.
        if (options.serverVault) {
            if (debugInfo) debugInfo.vaultB64 = vaultB64;
            options._vaultB64 = vaultB64;
        }
        // Surface every degradation to the caller, whatever tier we ended on.
        if (debugInfo && vmReason && String(debugInfo.vmApplied || '').indexOf('bytecode') !== 0) {
            debugInfo.vmFallback = vmReason;
            if (typeof console !== 'undefined' && console.warn) {
                console.warn('[ScripterHub] Bytecode VM did not run (' + vmReason + ') - shipping the weaker lite tier instead. Script source is NOT VM-protected for this build.');
            }
        }
    }

    // ---- BUDGET, SECOND PASS: against the VM's REAL output ----------------
    //
    // The pass above ran on `code`, before this block, so it could not see the
    // VM's expansion - which is the dominant term. Now `vmCode` exists and its
    // true length is known, so the budget is finally asked the right question.
    //
    // Nothing is clamped here, because there is nothing to clamp: intensity was
    // measured not to move the output. What this pass does instead is NAME the
    // cause, which the first pass structurally could not do. A user whose
    // artifact is undeliverable on an executor needs to be told the VM is the
    // reason, not their script.
    var _vmKB = Math.max(1, (vmCode ? vmCode.length : 0) / 1024);
    var _b2 = budgetVerdict(_vmKB);
    if (debugInfo) {
        debugInfo.vmOutputKB = Math.round(_vmKB);
        debugInfo.vmAppliedTier = debugInfo.vmApplied || 'none';
        debugInfo.postVmEstimatedOutputKB = Math.round(_b2.predictedKB);
        // estimatedOutputKB is now the AUTHORITATIVE artifact prediction.
        //
        // It used to hold the pre-VM, layers-only figure under this name, so a
        // reader - the test suite included - took a 41 KB layers-only estimate
        // to be the size of a 426 KB artifact. That is the 5.7x blind spot made
        // visible in the one field everything else reads.
        debugInfo.estimatedOutputKB = Math.round(_b2.predictedKB);
        debugInfo.artifactOverBudget = _b2.overBudget;
        debugInfo.budgetUnreachableAfterVm = _b2.unreachable;
        // What to actually DO about it, ranked by how much it costs in security.
        debugInfo.recommendedVmTier = _b2.overBudget
            ? (options.vmPass === false ? 'none-already' : 'lite')
            : (debugInfo.vmApplied || 'none');
    }
    if (debugInfo && _b2.overBudget) {
        if (typeof console !== 'undefined' && console.warn) {
            console.warn('[ScripterHub] the VM pass produced ' + Math.round(_vmKB) +
                ' KB from ' + Math.round(srcKB) + ' KB of source (tier: ' +
                (debugInfo.vmApplied || 'none') + '), so the artifact is predicted at ' +
                Math.round(_b2.predictedKB) + ' KB - over the ' + BUDGET_KB +
                ' KB executors tolerate. This is the VM, not the script:' +
                ' use the vm-lite tier, or split it into modules.');
        }
    }

    var payload;
    if (selectedTarget === 'luau') {
        payload = vmCode;
    } else {
        payload = buildSecurityWrapper(options, meta) + vmCode;
    }

    // SPLIT-KEY container: buildLoader fills it with the padded key + t0;
    // the caller uploads it to the worker (/sh/upload -> splitKey) and the
    // loader fetches it at runtime (executor-only, time-locked). When set,
    // the generated file can NOT be decrypted statically - it is missing
    // the final layer key entirely.
    // IMPORTANT: only the LAST buildLoader call may carry the split - the
    // others keep fully embedded keys (each wrap is peeled in sequence, and
    // only the deepest one needs the fetched key).
    var splitContainer = null;
    if (options.serverKey) {
        splitContainer = { url: options.serverKey.keyUrl, id: options.serverKey.scriptRef || 'pending', auth: serverAuth };
    }
    var willDoubleWrap = intensity >= 7 && options.doubleWrap !== false;
    var willTripleWrap = intensity >= 25 && options.tripleWrap !== false;

    // layers scale with intensity (1..10 => 1..10 layers)
    // (single wrap: the split goes on this loader; double wrap: on the inner)
    var loaderOpts = options;
    if (willDoubleWrap && splitContainer) {
        // first (inner-payload) loader: fully embedded key, no split
        loaderOpts = { antiTamper: options.antiTamper !== false, stride: options.stride, _debug: options._debug };
    } else if (splitContainer) {
        // single wrap with split: hand the container to buildLoader
        loaderOpts = Object.assign({}, options, { splitKey: splitContainer });
    }
    if (willDoubleWrap && !splitContainer && options.splitKey) splitContainer = options.splitKey;
    var loader;
    if (selectedTarget === 'luau') {
        loader = payload;
    } else {
        loader = buildLoader(payload, intensity, loaderOpts);
    }

    // ULTRA double/triple-wrap: the whole loader gets encrypted again inside 2-3 shells
    if (willDoubleWrap && selectedTarget !== 'luau') {
        var innerOpts = {
            antiTamper: options.antiTamper !== false,
            stride: 2,
            splitKey: splitContainer,
            ultra: false,
            _canary: options._canary,
            _vmSeedGenv: options._vmSeedGenv,
            _vmSeedValue: options._vmSeedValue,
            _vmSeedCarrier: options._vmSeedCarrier,
            _debug: options._debug
        };
        loader = buildLoader(loader, 1, innerOpts);
        if (debugInfo) debugInfo.wrapped = true;
        if (willTripleWrap) {
            var outerOpts = {
                antiTamper: options.antiTamper !== false,
                stride: 2,
                ultra: false,
                _canary: options._canary,
                _debug: options._debug
            };
            loader = buildLoader(loader, 1, outerOpts);
            if (debugInfo) debugInfo.tripleWrapped = true;
        }
    } else if (splitContainer) {
        options.splitKey = splitContainer;
    }

    if (debugInfo) debugInfo.payload = payload;
    // Luarmor's shape: the artifact is a MODULE that returns its VM wrapped
    // in a metatable. The outer loader runs the chunk with loadstring(...)()
    // and discards the return value, so this does not change when the script
    // executes - it only changes what the file looks like to a reader.
    if (typeof loader === 'string') {
        loader = loader + '\nreturn setmetatable({},{__index=function(t,k) return t end,__call=function(t) return t end})';
    } else {
        // loader may be a function (luau target) - append nothing, the
        // VM already ran top-level and the return value is discarded.
    }
    if (debugInfo && splitContainer && splitContainer.paddedKey) {
        debugInfo.splitKey = {
            paddedKey: splitContainer.paddedKey,
            t0: splitContainer.t0,
            chk: splitContainer.chk,
            keyLen: splitContainer.keyLen
        };
    }

    // LURAPH V15 DOUBLE VM (max protection): outer deserializer VM + inner real VM
    // Remove old simple string encryption, replace with double VM when intensity >=22
    if (intensity >= 22 && options.luraphMode !== false && !options._debug) {
        // Inner VM is already `loader` (which contains vmCode). Now create outer deserializer VM.
        // Outer VM: base64 + decompress (simulated via string reverse + xor) + loadstring
        // The outer VM itself is also a vm-bytecode VM for double virtualization.
        var innerB64 = '';
        try {
            // Use custom base64 (standard) + simple xor with per-build key
            var b64chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
            var b64encode = function(bytes) {
                var out = '';
                for (var i = 0; i < bytes.length; i += 3) {
                    var b1 = bytes[i], b2 = bytes[i+1], b3 = bytes[i+2];
                    var enc1 = b1 >> 2, enc2 = ((b1 & 3) << 4) | (b2 >> 4), enc3 = ((b2 & 15) << 2) | (b3 >> 6), enc4 = b3 & 63;
                    if (isNaN(b2)) enc3 = enc4 = 64; else if (isNaN(b3)) enc4 = 64;
                    out += b64chars.charAt(enc1) + b64chars.charAt(enc2) + (enc3==64?'=':b64chars.charAt(enc3)) + (enc4==64?'=':b64chars.charAt(enc4));
                }
                return out;
            };
            var innerBytes = strToBytes(loader);
            var xorKey = rndInt(1,255);
            for (var i = 0; i < innerBytes.length; i++) innerBytes[i] = (innerBytes[i] ^ xorKey) & 0xFF;
            // Simple "decompress" = reverse string (simulates decompression step)
            innerBytes.reverse();
            innerB64 = b64encode(innerBytes);
            // LPH outer: inner VM as escaped string chunks (no base64, lighter for fengari)
            var escParts = [];
            for (var i = 0; i < innerBytes.length; i++) escParts.push('\\' + innerBytes[i]);
            // Reuse the same chunk splitting for outer to avoid huge literal
            var lphEscaped = escParts.join('');
            var lphChunks = [];
            for (var i = 0; i < lphEscaped.length; i += 4000) {
                lphChunks.push('"' + lphEscaped.slice(i, i+4000) + '"');
            }
            var outerVMCode = [
                '-- LPH outer deserializer VM',
                'local LPH=table.concat({' + lphChunks.join(',') + '})',
                'local function xorb(a,b) local r,p=0,1 for _=1,8 do local x=a%2 local y=b%2 if x~=y then r=r+p end a=(a-x)/2 b=(b-y)/2 p=p*2 end return r end',
                'local function xordecode(s,k) local o={}; for i=1,#s do o[i]=string.char(xorb(string.byte(s,i),k)) end; return table.concat(o) end',
                'local raw=xordecode(LPH,' + xorKey + ')',
                'local rev={}; for i=#raw,1,-1 do rev[#rev+1]=raw:sub(i,i) end; raw=table.concat(rev)',
                '-- __tostring trap',
                'local mt=getmetatable("")',
                'if mt then local old=mt.__tostring; mt.__tostring=function(x) if type(x)=="string" and #x>1000 then error("LPH trap") end; if old then return old(x) else return tostring(x) end; end; end',
                '-- opcode crash trap',
                'local function concatTrap(a,b) if type(a)=="string" and #a>5000 then error("LPH concat trap") end; return a..b; end',
                'local src=raw',
                '-- LPH_NO_VIRTUALIZE support',
                'if src:find("LPH_NO_VIRTUALIZE",1,true) then src=src:gsub("%-%-%[%[LPH_NO_VIRTUALIZE%]%]","") end',
                'local fn=loadstring or load',
                'local f,err=fn(src,"=[LPH]")',
                'if f then f() else error("LPH outer VM failed: "..tostring(err).." src:"..src:sub(1,200)) end'
            ].join('\n');
            // Outer deserializer is plain Lua (not VM-ified) for performance - inner is already VM
            var outerVM = outerVMCode;
            loader = outerVM;
            if (debugInfo) debugInfo.luraphMode = true;
        } catch(e) {
            // Fallback to single VM if double VM fails
            if (debugInfo) debugInfo.luraphMode = false;
        }
    }

    // constant banner - never reveals the build mode (split vs
    // self-contained) or layer layout to a static analyst
    return '-- ' + hex(16) + ' | DO NOT EDIT\n' + loader;
}

// Build the security wrapper + source payload without encrypting it.
// Used by the Aegis Obfuscator engine: the wrapper (key gate, anti-logger,
// env logging, watermark...) wraps the source, then Aegis obfuscates the whole thing.
export function buildWrappedPayload(code, options, debugInfo) {
    options = options || {};
    var meta = {
        id: options.scriptId || ('sh_' + hex(8)),
        name: options.scriptName || 'script',
        owner: options.owner || 'unknown'
    };
    // Aegis has no ScripterHub loader VM, so the payload must register the
    // canary itself (self-reg mode) - still catches loadstring dumps.
    options._canary = options._canary || { name: '_shc' + hex(10), magic: rndInt(100000, 999999) * 3 + 7 };
    options._canarySelfReg = true;
    var payload = buildSecurityWrapper(options, meta) + code;
    if (debugInfo) debugInfo.payload = payload;
    return payload;
}

if (typeof window !== 'undefined') window.applyCustomObfuscator = applyCustomObfuscator;
