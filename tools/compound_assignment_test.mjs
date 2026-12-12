// =============================================================================
// COMPOUND ASSIGNMENT REWRITE — regression tests
// =============================================================================
// Luau `+=`/`-=`/... is not Lua 5.1, so applyCustomObfuscator rewrites it to
// plain assignment before parsing. The old rewrite used a regex whose RHS
// capture ran to end-of-line and only peeled ONE trailing block terminator.
// Single-line nested blocks broke:
//
//     if c then if d then used += 1 end end
//       -> used = used + (1 end) end      -- syntax error, reported by user
//
// and a same-line else branch was swallowed into the parentheses:
//
//     if c then y += 1 else y += 7 end
//       -> y = y + (1 else y += 7) end    -- syntax error
//
// These cases obfuscate AND execute the result in fengari, so both the parse
// and the semantics are pinned.
// Run: node tools/compound_assignment_test.mjs
// =============================================================================

import assert from 'assert';
import luaparse from 'luaparse';
import * as fengari from 'fengari';
import { applyCustomObfuscator } from '../custom-obfuscator.js';
import { vmSetLuaparse } from '../vm-pass.js';
import { vmBCSetLuaparse } from '../vm-bytecode.js';

vmSetLuaparse(luaparse);
vmBCSetLuaparse(luaparse);
globalThis.window = globalThis;

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

const PRELUDE = [
    'SHUTDOWN=false',
    'game={Shutdown=function() SHUTDOWN=true end,GetService=function() return {} end}',
    'RESULT=nil'
].join('\n');

function runLua(code) {
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);
    lauxlib.luaL_dostring(L, to_luastring(PRELUDE));
    const status = lauxlib.luaL_dostring(L, to_luastring(code));
    if (status !== lua.LUA_OK) {
        throw new Error('Lua runtime error: ' + to_jsstring(lua.lua_tostring(L, -1)));
    }
    return L;
}

function resultOf(L) {
    lua.lua_getglobal(L, to_luastring('RESULT'));
    const t = lua.lua_type(L, -1);
    if (t === lua.LUA_TNUMBER) return lua.lua_tonumber(L, -1);
    return to_jsstring(lua.lua_tostring(L, -1));
}

const CASES = [
    // The exact reported line shape: two nested single-line ifs.
    ['nested single-line ifs (reported bug)',
        'local used = 0\nlocal n = "sphere"\nlocal function useTool(t) return true end\n' +
        'if string.find(n, "sphere") or string.find(n, "fury") then if useTool({}) then used += 1 end end\nRESULT = used',
        1],
    ['triple nested ifs on one line',
        'local x = 0\nif true then if true then if true then x += 5 end end end\nRESULT = x',
        5],
    ['same-line else branch, compound on both sides',
        'local y = 0\nif false then y += 1 else y += 7 end\nRESULT = y',
        7],
    ['same-line elseif chain',
        'local y = 0\nif false then y += 1 elseif true then y += 9 end\nRESULT = y',
        9],
    ['semicolons and other operators',
        'local z = 10; z -= 3; z *= 2\nRESULT = z',
        14],
    ['RHS is a function literal call',
        'local a = 1\na += (function() return 4 end)()\nRESULT = a',
        5],
    ['compound inside a function body on one line',
        'local q = 0\nlocal function bump() q += 2 end\nbump(); bump()\nRESULT = q',
        4],
    ['dotted and indexed LHS',
        'local o = { v = 10 }\no.v += 5\nlocal arr = { 1 }\narr[1] += 4\nRESULT = o.v + arr[1]',
        20],
    ['single-line for loop',
        'local f = 0\nfor i = 1, 3 do f += i end\nRESULT = f',
        6],
    ['single-line while loop',
        'local w = 0\nwhile w < 3 do w += 1 end\nRESULT = w',
        3],
    ['repeat/until on one line',
        'local r = 0\nrepeat r += 1 until r >= 3\nRESULT = r',
        3],
    ['RHS ends with a balanced call',
        'local c = 0\nc += #("abc")\nRESULT = c',
        3],
    ['compound LHS text inside a string stays untouched',
        'RESULT = "x += 99 end"',
        'x += 99 end'],
    ['closure body then call',
        'local g = 0\n(function() g += 3 end)()\nRESULT = g',
        3],
    ['concat-assign',
        'local s = "a"\ns ..= "b"\nRESULT = s',
        'ab'],
    ['trailing comment after the statement',
        'local m = 1\nm += 2 -- bump it\nRESULT = m',
        3],
];

let pass = 0, fail = 0;
for (const [name, src, expected] of CASES) {
    try {
        const out = applyCustomObfuscator(src, { intensity: 3, antiSkid: false, antiTamper: false });
        const L = runLua(out);
        const got = resultOf(L);
        assert.strictEqual(got, expected, 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(got));
        pass++;
        console.log('  ok   ' + name);
    } catch (e) {
        fail++;
        console.log('  FAIL ' + name + ' -> ' + String(e && e.message).split('\n')[0]);
    }
}

console.log('========================================================================');
console.log('COMPOUND ASSIGNMENT   ' + pass + ' passed, ' + fail + ' failed');
console.log('========================================================================');
if (fail) process.exit(1);
