// Functional test for ASTROPOLY host-side game logic (multiplayer.js + data.js)
const fs = require('fs');
const vm = require('vm');

const notifications = [];
const ctx = {};
ctx.console = console;
ctx.window = {
    showNotificationLocal: (m) => notifications.push(m),
    updateGameUI: () => {},
    promptBuyLocal: (i, p) => { ctx._promptedBuy = { i, p }; },
    showCardLocal: () => {},
    onChatLocal: (m) => { ctx._chat = m; }
};
ctx.document = { getElementById: () => ({ classList: { add() {}, remove() {}, contains: () => false } }) };
ctx.alert = () => {};
ctx.confirm = () => true;
ctx.location = { reload: () => {} };
ctx.Peer = function () {};
vm.createContext(ctx);

vm.runInContext(fs.readFileSync('data.js', 'utf8'), ctx);
vm.runInContext(fs.readFileSync('multiplayer.js', 'utf8'), ctx);

const ev = (code) => vm.runInContext(code, ctx);
ev('isHost = true; myPeerId = "HOST";');
ev('addPlayerBase("HOST", "Anfitrión");');
ev('addPlayerBase("P2", "Gamer 2");');
ev('addPlayerBase("P3", "Gamer 3");');
const gs = () => ev('gameState');

function reset() {
    ev('gameState.players.forEach(p=>{p.position=0;p.credits=1000;p.jailTurns=0;p.gifts=[];});');
    ev('gameState.properties={};gameState.houses={};gameState.mortgaged={};');
    ev('gameState.turnIndex=0;gameState.hasRolled=false;gameState.extraRoll=false;gameState.skipNextAdvance=false;gameState.consecutiveDoubles=0;gameState.gameOver=false;gameState.winnerId=null;gameState.started=true;');
    // Rebuild the canonical roster (players may have been removed previously)
    ev('gameState.players = [];');
    ev('addPlayerBase("HOST","Anfitrión");');
    ev('addPlayerBase("P2","Gamer 2");');
    ev('addPlayerBase("P3","Gamer 3");');
    ev('gameState.players.forEach(p=>{p.position=0;p.credits=1000;p.jailTurns=0;p.gifts=[];});');
    notifications.length = 0;
    ctx._promptedBuy = null;
    ctx._chat = null;
}
function act(playerId, action) {
    ev('handleAction(' + JSON.stringify(action) + ', "' + playerId + '");');
    return JSON.parse(JSON.stringify(gs()));
}
// Host-side move helper: rolls are processed through processMove (host-authoritative).
function mv(playerId, d1, d2) {
    ev('processMove(gameState.players.find(p=>p.id==="' + playerId + '"), ' + d1 + ', ' + d2 + ');');
    return JSON.parse(JSON.stringify(gs()));
}
function player(id) {
    return JSON.parse(JSON.stringify(gs().players.find(p => p.id === id)));
}
function current() { return gs().players[gs().turnIndex].id; }

let pass = 0, fail = 0;
function check(name, cond) {
    if (cond) { pass++; console.log('  ✔ ' + name); }
    else { fail++; console.log('  ✘ FAIL: ' + name); }
}

console.log('--- 1. Turn order, cards & buy ---');
reset();
let s = mv('HOST', 1, 2); // +3 -> cell 3 (sorpresa)
check('HOST landed on 3 (surprise card)', player('HOST').position === 3);
check('card blocks turn', current() === 'HOST');
act('HOST', { action: 'NEXT_TURN' });
check('turn -> P2', current() === 'P2');
s = mv('P2', 2, 2); // +4 -> cell 4 (Mercurio), DOBLES
check('P2 landed on 4 (Mercurio)', player('P2').position === 4);
s = act('P2', { action: 'BUY', cellIndex: 4 });
check('P2 owns Mercurio', s.properties[4] === 'P2');
check('P2 credits 900', player('P2').credits === 900);
check('dobles => P2 keeps turn', current() === 'P2');
s = mv('P2', 2, 3); // +5 -> cell 9 (Saturno), no dobles
s = act('P2', { action: 'PASS', cellIndex: 9 });
check('P2 passed; turn -> P3', current() === 'P3');

console.log('--- 2. Rent (base) ---');
reset();
ev('gameState.properties[4]="P2";'); // Mercurio baseRent 6
ev('gameState.players.find(p=>p.id==="HOST").position = 1;');
s = mv('HOST', 1, 2); // +3 -> cell 4
check('HOST landed on Mercurio (4)', player('HOST').position === 4);
check('HOST paid 6 rent', player('HOST').credits === 994);
check('P2 received 6', player('P2').credits === 1006);
check('turn advanced to P2', current() === 'P2');

console.log('--- 3. Houses & rent escalation ---');
reset();
ev('gameState.properties[4]="P2";');
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 }); // cost 50
check('1 house on Mercurio', s.houses[4] === 1);
check('P2 credits 950', player('P2').credits === 950);
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 });
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 });
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 });
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 });
check('5 houses = hotel', s.houses[4] === 5);
check('P2 credits 750', player('P2').credits === 750);
// cannot build a 6th
s = act('P2', { action: 'BUILD_HOUSE', cellIndex: 4 });
check('cannot build > hotel', s.houses[4] === 5);
ev('gameState.players.find(p=>p.id==="HOST").position = 1;');
s = mv('HOST', 1, 2); // -> 4, hotel rent 550
check('hotel rent 550 charged', player('HOST').credits === 450);

console.log('--- 4. Mortgage ---');
reset();
ev('gameState.properties[4]="P2";');
s = act('P2', { action: 'MORTGAGE', cellIndex: 4 });
check('Mercurio mortgaged', s.mortgaged[4] === true);
check('P2 +50 mortgage', player('P2').credits === 1050);
ev('gameState.players.find(p=>p.id==="HOST").position = 1;');
s = mv('HOST', 1, 2); // -> 4 mortgaged -> no rent
check('mortgaged => no rent', player('HOST').credits === 1000);
s = act('P2', { action: 'UNMORTGAGE', cellIndex: 4 });
check('unmortgaged', s.mortgaged[4] === undefined);
check('P2 paid 50 back', player('P2').credits === 1000);

console.log('--- 5. Jail: 3 doubles -> straight to jail ---');
reset();
ev('gameState.properties[4]="P2";'); // avoid buy prompts on the doubles dance
ev('gameState.turnIndex = 1;'); // P2's turn
s = mv('P2', 2, 2); // doble #1 -> cell 4 (own)
check('doble #1 keeps turn', current() === 'P2');
s = mv('P2', 2, 2); // doble #2 -> cell 8 (prompt)
s = act('P2', { action: 'BUY', cellIndex: 8 });
check('P2 owns Júpiter (8)', s.properties[8] === 'P2');
check('doble #2 keeps turn', current() === 'P2');
s = mv('P2', 2, 2); // doble #3 -> JAIL, no move
check('P2 sent to cell 14', player('P2').position === 14);
check('jailTurns = 3', player('P2').jailTurns === 3);
check('3rd doble did not move (not at 12)', player('P2').position !== 12);
check('turn passed to P3', current() === 'P3');

console.log('--- 6. Jail escape & payment ---');
// current is P3 (after P2 was jailed). Turn order: P3 -> HOST -> P2.
mv('P3', 1, 2);
act('P3', { action: 'NEXT_TURN' });
mv('HOST', 1, 2);
act('HOST', { action: 'NEXT_TURN' });
check('turn -> P2', current() === 'P2');
s = mv('P2', 1, 2); // no dobles -> stays
check('failed escape, jailTurns 2', player('P2').jailTurns === 2);
check('P2 stayed at 14', player('P2').position === 14);
check('turn advanced to P3', current() === 'P3');
// P3 -> HOST -> P2 again
mv('P3', 1, 2);
act('P3', { action: 'NEXT_TURN' });
mv('HOST', 1, 2);
act('HOST', { action: 'NEXT_TURN' });
check('turn -> P2 again', current() === 'P2');
s = act('P2', { action: 'PAY_JAIL' });
check('paid fine, jailTurns 0', player('P2').jailTurns === 0);
check('P2 can roll again (still current)', current() === 'P2');

console.log('--- 7. Bankruptcy -> skip-next-advance + victory ---');
reset();
ev('gameState.properties[2]="P2";gameState.houses[2]=5;gameState.players.find(p=>p.id==="P2").credits=5000;');
// HOST (current, index 0) rolls a double (1,1)=2 onto Marte (2) with hotel
s = mv('HOST', 1, 1);
check('HOST landed on 2', player('HOST').position === 2);
check('HOST paid 600 hotel rent', player('HOST').credits === 400);
check('doble keeps HOST current', current() === 'HOST');
// HOST rolls again (2,3)=5 -> 7 (JUST VISITING) -> advances to P2
s = mv('HOST', 2, 3);
check('turn -> P2', current() === 'P2');
// Walk back to HOST: P2 rolls (card), P3 rolls (card)
s = mv('P2', 1, 2); // P2 -> 3 (card)
act('P2', { action: 'NEXT_TURN' }); // close -> P3
s = mv('P3', 1, 2); // P3 -> 3 (card)
act('P3', { action: 'NEXT_TURN' }); // close -> HOST
check('turn -> HOST', current() === 'HOST');
ev('gameState.properties[9]="HOST";'); // give HOST a property to verify it is freed
s = act('HOST', { action: 'BUILD_HOUSE', cellIndex: 9 }); // build on it (validates house flow too)
check('HOST built on its property', s.houses[9] === 1);
ev('gameState.players.find(p=>p.id==="HOST").credits = 5;');
ev('gameState.players.find(p=>p.id==="HOST").position = 0;');
s = mv('HOST', 1, 1); // -> 2, hotel rent 600 -> bankrupt
check('HOST removed (bankrupt)', !s.players.some(p => p.id === 'HOST'));
check('HOST properties freed', !s.properties[9] && !s.houses[9]);
check('NEXT player (P2) takes turn, not skipped', current() === 'P2' && s.hasRolled === false);
// Finish: bankrupt P2 so P3 wins (P2 is current with a fresh turn)
ev('gameState.properties[6]="P3";gameState.houses[6]=5;gameState.players.find(p=>p.id==="P2").credits=0;gameState.players.find(p=>p.id==="P2").position=3;');
s = mv('P2', 1, 2); // 3+3=6 -> hotel rent 750 -> bankrupt
check('P2 removed', !s.players.some(p => p.id === 'P2'));
check('GAME OVER, P3 wins', s.gameOver === true && s.winnerId === 'P3');

console.log('--- 8. Chat relay ---');
reset();
act('P2', { action: 'CHAT', text: 'hola' });
check('host received chat', ctx._chat && ctx._chat.text === 'hola' && ctx._chat.name === 'Gamer 2');

console.log('--- 9. NEXT_TURN idempotency ---');
reset();
s = mv('HOST', 1, 2); // -> 3 (card)
act('HOST', { action: 'NEXT_TURN' }); // close card -> advance
check('turn -> P2 after card close', current() === 'P2');
s = act('P2', { action: 'NEXT_TURN' }); // stray close from another client
check('stray NEXT_TURN does not advance twice', current() === 'P2' && s.hasRolled === false);

console.log('--- 10. Question card + dobles + removal (no lingering flag) ---');
reset();
ev('gameState.turnIndex = 1;'); // P2 current
ev('gameState.players.find(p=>p.id==="P2").position = 6;');
s = mv('P2', 2, 2); // dobles +4 -> 10 (question)
check('P2 landed on question (10)', player('P2').position === 10);
check('P2 still current (dobles)', current() === 'P2');
ev('gameState.players.find(p=>p.id==="P2").credits = 10;');
s = act('HOST', { action: 'QUESTION_ANSWER', correct: false }); // host judges; penalty bankrupts P2
check('P2 removed after penalty', !s.players.some(p => p.id === 'P2'));
const np = current();
check('next player (P3) is current', np === 'P3');
s = mv(np, 1, 2); // P3 moves (card cell 3)
const s2 = act(np, { action: 'NEXT_TURN' }); // close card
check('turn advanced exactly once after removal (no free extra turn)', current() !== np && s2.hasRolled === false);

console.log('--- 11. Security hardening ---');
reset();
// 11a: the MOVE action (client-supplied dice) no longer exists
s = act('P2', { action: 'MOVE', d1: 6, d2: 6 });
check('MOVE action is rejected (no movement, no roll flag)', player('P2').position === 0 && s.hasRolled === false);
// 11b: ROLL is host-authoritative; non-current player cannot roll
const before = JSON.parse(JSON.stringify(gs()));
s = act('P2', { action: 'ROLL' }); // HOST is current after reset
check('ROLL rejected for non-current player', s.turnIndex === before.turnIndex && s.hasRolled === false);
s = act('HOST', { action: 'ROLL' });
check('HOST roll sets lastDice (1-6 each)', s.lastDice && s.lastDice.length === 2 && s.lastDice[0] >= 1 && s.lastDice[0] <= 6 && s.lastDice[1] >= 1 && s.lastDice[1] <= 6);
check('HOST rolled (hasRolled true)', s.hasRolled === true);
if (s.lastDice && (player('HOST').position === 3 || player('HOST').position === 17) && s.hasRolled) act('HOST', { action: 'NEXT_TURN' });
// 11c: non-host cannot start/kick/restart
reset();
s = act('P2', { action: 'KICK_PLAYER', playerId: 'P3' });
check('non-host cannot kick', s.players.some(p => p.id === 'P3'));
s = act('P2', { action: 'START_GAME' });
check('non-host cannot force-start (started unchanged)', s.started === true);
ev('gameState.players.find(p=>p.id==="P2").credits = 500;');
s = act('P2', { action: 'RESTART_GAME' });
check('non-host cannot restart (credits not reset)', s.players.find(p => p.id === 'P2').credits === 500);
// 11d: BUY requires an active purchase prompt
reset();
s = act('P2', { action: 'BUY', cellIndex: 4 });
check('BUY without prompt rejected', !s.properties[4]);
// 11d2: stray PASS without a prompt must NOT advance the turn (anti turn-skip)
reset();
const ti0 = gs().turnIndex;
s = act('P2', { action: 'PASS', cellIndex: 0 });
check('stray PASS without prompt does not advance turn', gs().turnIndex === ti0);
// 11e: BUY for a different cell than prompted is rejected
ev('gameState.turnIndex = 1;');
mv('P2', 2, 2); // -> 4 (Mercurio) opens buy prompt
s = act('P2', { action: 'BUY', cellIndex: 8 });
check('BUY for non-prompted cell rejected', !s.properties[8] && !s.properties[4]);
// 11f: only the host can judge question answers
reset();
ev('gameState.turnIndex = 1;');
ev('gameState.players.find(p=>p.id==="P2").position = 6;');
mv('P2', 2, 2); // -> 10 (question), dobles -> P2 still current
const beforeQ = JSON.parse(JSON.stringify(gs()));
s = act('P2', { action: 'QUESTION_ANSWER', correct: true });
check('non-host answer ignored', JSON.stringify(s.players) === JSON.stringify(beforeQ.players));
s = act('HOST', { action: 'QUESTION_ANSWER', correct: true });
check('host answer applies reward', s.players[1].credits > beforeQ.players[1].credits);

console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail > 0 ? 1 : 0);
