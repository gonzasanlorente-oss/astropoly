let currentLang = 'es';
let pendingBuyCell = null;
let manageCellIndex = null;

/* ========== SOUNDS (Web Audio, no external files) ========== */
const Sound = {
    ctx: null,
    ensure() {
        if (!this.ctx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (AC) this.ctx = new AC();
        }
        if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    },
    tone(freq, dur = 0.1, type = 'sine', vol = 0.12, delay = 0) {
        this.ensure();
        if (!this.ctx) return;
        const t0 = this.ctx.currentTime + delay;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = type;
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, t0);
        gain.gain.linearRampToValueAtTime(vol, t0 + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
        osc.connect(gain).connect(this.ctx.destination);
        osc.start(t0);
        osc.stop(t0 + dur + 0.02);
    },
    click() { this.tone(320, 0.06, 'square', 0.06); },
    tick() { this.tone(440, 0.07, 'square', 0.07); },
    notify() { this.tone(880, 0.09, 'sine', 0.1); },
    chat() { this.tone(1200, 0.06, 'sine', 0.06); },
    roll() { for (let i = 0; i < 6; i++) this.tone(180 + Math.random() * 120, 0.05, 'square', 0.05, i * 0.06); },
    diceResult() { this.tone(520, 0.1, 'sine', 0.12); this.tone(780, 0.14, 'sine', 0.12, 0.08); },
    buy() { this.tone(523, 0.09, 'sine', 0.12); this.tone(659, 0.09, 'sine', 0.12, 0.09); this.tone(784, 0.14, 'sine', 0.12, 0.18); },
    card() { this.tone(600, 0.12, 'triangle', 0.12); this.tone(900, 0.16, 'triangle', 0.12, 0.1); },
    question() { this.tone(700, 0.08, 'triangle', 0.1); this.tone(880, 0.08, 'triangle', 0.1, 0.08); this.tone(1046, 0.12, 'triangle', 0.1, 0.16); },
    jail() { this.tone(140, 0.25, 'sawtooth', 0.09); },
    win() { [523, 659, 784, 1046].forEach((f, i) => this.tone(f, 0.16, 'triangle', 0.12, i * 0.13)); },
    kick() { this.tone(400, 0.12, 'sawtooth', 0.09); this.tone(200, 0.2, 'sawtooth', 0.09, 0.1); }
};
document.addEventListener('pointerdown', () => Sound.ensure(), { passive: true });

/* ========== Helpers ========== */
function showNotification(msg) {
    const container = document.getElementById('notification-container');
    const div = document.createElement('div');
    div.className = 'notification';
    div.textContent = msg;
    container.appendChild(div);
    Sound.notify();
    setTimeout(() => { if (div.parentNode) container.removeChild(div); }, 4000);
}

// Escape untrusted text before inserting it into innerHTML (XSS hardening).
function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ROOM_CODE_RE = /^[A-Za-z0-9_-]{3,64}$/; // alphanumeric + hyphens/underscores, supports PeerJS UUIDs
function validRoomCode(code) {
    return ROOM_CODE_RE.test(code);
}

// Hosts get a short code by default (5 chars, no 0/O/1/I) so it can actually be
// typed on a phone; the old default was a 36-character UUID.
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
let autoCodeRetries = 0;
let pendingAutoCode = false;
function randomRoomCode(length = 5) {
    const bytes = new Uint8Array(length);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
    let code = '';
    for (let i = 0; i < length; i++) code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    return code;
}

function leaveToMenu() {
    stopHeartbeat();
    closePeer(); // signaling socket + every data connection
    isHost = false;
    myPeerId = null;
    Object.assign(gameState, {
        players: [], turnIndex: 0, started: false, hasRolled: false,
        properties: {}, houses: {}, mortgaged: {}, consecutiveDoubles: 0,
        extraRoll: false, skipNextAdvance: false, gameOver: false, winnerId: null,
        lastDice: null, pendingBuy: null,
        usedSurpriseIds: [], usedQuestionIds: []
    });
    pendingBuyCell = null;
    manageCellIndex = null;
    window.playerTokens = {};
    window._winnerShown = false;
    window._lastDiceKey = null;
    ['card-modal', 'buy-modal', 'winner-modal', 'disconnect-modal'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
    document.getElementById('game-screen').classList.remove('active');
    document.getElementById('main-menu').classList.add('active');
    document.getElementById('lobby-status').textContent = '';
    document.getElementById('btn-create-game').disabled = false;
    document.getElementById('btn-join-game').disabled = false;
    document.getElementById('dice-result').textContent = '--';
}

document.addEventListener('DOMContentLoaded', () => {
    window.currentLang = currentLang;
    initUI();
    renderBoard();
    updateLanguageTexts();
});

// Disables the menu buttons while a create/join attempt is in flight and clears
// the "Creando sala.../Conectando..." message once it resolves.
function setLobbyBusy(message) {
    document.getElementById('lobby-status').textContent = message || '';
    const busy = !!message;
    document.getElementById('btn-create-game').disabled = busy;
    document.getElementById('btn-join-game').disabled = busy;
}

// Aborts a failed create/join attempt: frees the signaling socket, restores the
// menu and tells the player what went wrong (it used to just hang forever).
// A single attempt can report the failure twice (PeerJS error + connection
// close), so only the first toast is kept.
let lastLobbyFailureAt = 0;
function failLobbyAttempt(message) {
    const now = Date.now();
    const duplicate = now - lastLobbyFailureAt < 2000;
    lastLobbyFailureAt = now;
    closePeer();
    isHost = false;
    myPeerId = null;
    setLobbyBusy(null);
    document.getElementById('game-screen').classList.remove('active');
    document.getElementById('main-menu').classList.add('active');
    if (message && !duplicate) showNotification(message);
}

function initUI() {
    // Menus
    function startCreate(customId) {
        setLobbyBusy('Creando sala...');
        initPeer(
            (id) => {
                isHost = true;
                setLobbyBusy(null);
                document.getElementById('current-room-code').textContent = id;
                document.getElementById('main-menu').classList.remove('active');
                document.getElementById('game-screen').classList.add('active');

                // Reset state for new session
                gameState.players = [];
                gameState.properties = {};
                gameState.houses = {};
                gameState.mortgaged = {};
                gameState.started = false;
                gameState.gameOver = false;
                gameState.winnerId = null;
                gameState.extraRoll = false;
                gameState.consecutiveDoubles = 0;

                // The host's player id is its own peer id, not the room code.
                addPlayerBase(myPeerId, 'Anfitrión');
                window.updateGameUI(gameState);
                startHeartbeat();
            },
            (state) => { },
            (peerid) => { console.log('Peer joined: ', peerid); },
            customId
        );
    }

    document.getElementById('btn-create-game').addEventListener('click', () => {
        const raw = document.getElementById('create-code').value.trim();
        if (raw && !validRoomCode(raw)) {
            alert(GameData.languages[currentLang].ROOM_CODE_INVALID);
            return;
        }
        if (typeof firebase === 'undefined' || !window.ASTROPOLY_DB_URL) {
            showNotification(GameData.languages[currentLang].CONNECTION_ERROR);
            return;
        }
        autoCodeRetries = 0;
        pendingAutoCode = !raw;
        startCreate(raw || randomRoomCode());
    });

    document.getElementById('btn-join-game').addEventListener('click', () => {
        const code = document.getElementById('join-code').value.trim();
        if (!code) return;
        if (!validRoomCode(code)) {
            alert(GameData.languages[currentLang].ROOM_CODE_INVALID);
            return;
        }
        if (typeof firebase === 'undefined' || !window.ASTROPOLY_DB_URL) {
            showNotification(GameData.languages[currentLang].CONNECTION_ERROR);
            return;
        }
        setLobbyBusy('Conectando...');
        initPeer((id) => {
            joinGame(code,
                (state) => { window.updateGameUI(state); },
                () => {
                    setLobbyBusy(null);
                    document.getElementById('current-room-code').textContent = code;
                    document.getElementById('main-menu').classList.remove('active');
                    document.getElementById('game-screen').classList.add('active');
                }
            );
        }, () => { }, () => { });
    });

    // Language selector
    document.querySelectorAll('.lang-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.lang-btn').forEach(b => b.classList.remove('active'));
            const target = e.currentTarget;
            target.classList.add('active');
            currentLang = target.dataset.lang;
            window.currentLang = currentLang;
            updateLanguageTexts();
        });
    });
    document.querySelector('.lang-btn[data-lang="es"]').classList.add('active');

    // Exit game
    document.getElementById('btn-exit-game').addEventListener('click', () => {
        const texts = GameData.languages[currentLang];
        if (!confirm(texts.SURE_EXIT)) return;
        if (!isHost) sendActionToHost({ action: 'LEAVE' });
        leaveToMenu();
    });

    // Modals & Buttons
    document.getElementById('btn-close-modal').addEventListener('click', () => {
        document.getElementById('card-modal').classList.add('hidden');
        sendActionToHost({ action: 'NEXT_TURN' });
    });

    document.getElementById('btn-correct').addEventListener('click', () => {
        document.getElementById('card-modal').classList.add('hidden');
        sendActionToHost({ action: 'QUESTION_ANSWER', correct: true });
    });

    document.getElementById('btn-incorrect').addEventListener('click', () => {
        document.getElementById('card-modal').classList.add('hidden');
        sendActionToHost({ action: 'QUESTION_ANSWER', correct: false });
    });

    document.getElementById('btn-reveal-answer').addEventListener('click', () => {
        document.getElementById('modal-answer-text').classList.remove('hidden');
        document.getElementById('btn-correct').classList.remove('hidden');
        document.getElementById('btn-incorrect').classList.remove('hidden');
        document.getElementById('btn-reveal-answer').classList.add('hidden');
    });

    // Dice: animated 2-dice roll. The HOST rolls the real result (anti-cheat);
    // the animation plays locally and the final value comes from the state update.
    document.getElementById('btn-roll-dice').addEventListener('click', () => {
        const btn = document.getElementById('btn-roll-dice');
        if (btn.disabled) return;
        btn.disabled = true;
        const el = document.getElementById('dice-result');
        Sound.roll();
        let i = 0;
        const iv = setInterval(() => {
            i++;
            if (i < 10) {
                el.textContent = `${Math.floor(Math.random() * 6) + 1} ${Math.floor(Math.random() * 6) + 1}`;
            } else {
                clearInterval(iv);
                el.classList.remove('dice-pop');
                void el.offsetWidth;
                el.classList.add('dice-pop');
                Sound.diceResult();
                sendActionToHost({ action: 'ROLL' });
            }
        }, 80);
    });

    // Jail
    document.getElementById('btn-pay-jail').addEventListener('click', () => {
        Sound.jail();
        sendActionToHost({ action: 'PAY_JAIL' });
    });

    // Buy / Pass
    document.getElementById('btn-buy').addEventListener('click', () => {
        if (pendingBuyCell !== null) {
            Sound.buy();
            sendActionToHost({ action: 'BUY', cellIndex: pendingBuyCell });
            promptManageLocal(pendingBuyCell, true);
        } else {
            document.getElementById('buy-modal').classList.add('hidden');
        }
    });

    document.getElementById('btn-pass').addEventListener('click', () => {
        Sound.click();
        sendActionToHost({ action: 'PASS', cellIndex: pendingBuyCell });
        document.getElementById('buy-modal').classList.add('hidden');
        pendingBuyCell = null;
        manageCellIndex = null;
        window.updateGameUI(gameState);
    });

    // Property management
    document.getElementById('btn-build-house').addEventListener('click', () => {
        if (manageCellIndex === null) return;
        Sound.tick();
        sendActionToHost({ action: 'BUILD_HOUSE', cellIndex: manageCellIndex });
    });
    document.getElementById('btn-sell-house').addEventListener('click', () => {
        if (manageCellIndex === null) return;
        Sound.tick();
        sendActionToHost({ action: 'SELL_HOUSE', cellIndex: manageCellIndex });
    });
    document.getElementById('btn-mortgage').addEventListener('click', () => {
        if (manageCellIndex === null) return;
        Sound.tick();
        sendActionToHost({ action: 'MORTGAGE', cellIndex: manageCellIndex });
    });
    document.getElementById('btn-unmortgage').addEventListener('click', () => {
        if (manageCellIndex === null) return;
        Sound.tick();
        sendActionToHost({ action: 'UNMORTGAGE', cellIndex: manageCellIndex });
    });
    document.getElementById('btn-manage-close').addEventListener('click', () => {
        Sound.click();
        document.getElementById('buy-modal').classList.add('hidden');
        manageCellIndex = null;
        pendingBuyCell = null;
        window.updateGameUI(gameState);
    });

    // Winner modal
    document.getElementById('btn-rematch').addEventListener('click', () => {
        sendActionToHost({ action: 'RESTART_GAME' });
    });
    document.getElementById('btn-return-menu').addEventListener('click', () => {
        leaveToMenu();
    });
    document.getElementById('btn-disconnect-return').addEventListener('click', () => {
        leaveToMenu();
    });

    // Start / restart
    document.getElementById('btn-start-game').addEventListener('click', () => {
        if (gameState.players.length < 2) {
            alert(GameData.languages[currentLang].WAITING_PLAYERS || 'Se necesitan al menos 2 jugadores.');
            return;
        }
        sendActionToHost({ action: 'START_GAME' });
    });

    document.getElementById('btn-restart-game').addEventListener('click', () => {
        const texts = GameData.languages[currentLang];
        if (confirm(texts.RESTART_GAME + '?')) {
            sendActionToHost({ action: 'RESTART_GAME' });
        }
    });

    // Chat
    document.getElementById('chat-toggle').addEventListener('click', () => {
        const box = document.getElementById('chat-box');
        box.classList.toggle('hidden');
        if (!box.classList.contains('hidden')) document.getElementById('chat-input').focus();
    });
    document.getElementById('chat-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendChat();
    });

    // Remote callbacks
    window.updateGameUI = updateGameUI;
    window.showCardLocal = showCardLocal;
    window.onChatLocal = (msg) => {
        const box = document.getElementById('chat-messages');
        const div = document.createElement('div');
        div.className = 'chat-msg';
        const nameSpan = document.createElement('span');
        nameSpan.style.color = msg.color;
        nameSpan.style.fontWeight = 'bold';
        nameSpan.textContent = msg.name + ': ';
        const txt = document.createElement('span');
        txt.textContent = msg.text;
        div.appendChild(nameSpan);
        div.appendChild(txt);
        box.appendChild(div);
        box.scrollTop = box.scrollHeight;
        Sound.chat();
    };
    window.showDisconnectLocal = () => {
        document.getElementById('disconnect-modal').classList.remove('hidden');
        Sound.jail();
    };
    window.promptBuyLocal = (cellIndex, price) => {
        pendingBuyCell = cellIndex;
        manageCellIndex = null;
        const cell = GameData.board[cellIndex];
        document.getElementById('buy-prop-name').textContent = cell.name;
        document.getElementById('buy-price').textContent = price;

        document.getElementById('r0').textContent = cell.baseRent;
        document.getElementById('r1').textContent = cell.rent1;
        document.getElementById('r2').textContent = cell.rent2;
        document.getElementById('r3').textContent = cell.rent3;
        document.getElementById('r4').textContent = cell.rent4;
        document.getElementById('rh').textContent = cell.rentHotel;
        document.getElementById('hc').textContent = cell.houseCost;
        document.getElementById('mt').textContent = cell.mortgage;

        const colorMap = {
            'brown': '#8B4513', 'lightblue': '#87CEEB', 'pink': '#FFC0CB', 'orange': '#FFA500',
            'red': '#FF0000', 'yellow': '#FFFF00', 'green': '#00FF00', 'darkblue': '#00008B'
        };
        document.getElementById('buy-card-header').style.backgroundColor = colorMap[cell.color] || '#333';

        document.getElementById('buy-section').classList.remove('hidden');
        document.getElementById('manage-section').classList.add('hidden');

        document.getElementById('btn-roll-dice').disabled = true;
        const modal = document.getElementById('buy-modal');
        modal.classList.remove('hidden');
        modal.style.display = 'block';
        Sound.tick();
    };
    window.showNotificationLocal = showNotification;

    // A join attempt that never opens (blocked NAT/firewall) or drops early.
    window.onJoinFailedLocal = function(reason) {
        const texts = GameData.languages[currentLang] || GameData.languages['es'];
        if (reason === 'room-not-found') failLobbyAttempt(texts.ROOM_NOT_FOUND);
        else if (reason === 'join-timeout') failLobbyAttempt(texts.JOIN_TIMEOUT);
        else failLobbyAttempt(texts.CONNECTION_ERROR);
    };

    // PeerJS error handler: re-enable buttons and show readable message
    window.onPeerErrorLocal = function(type, msg) {
        const texts = GameData.languages[currentLang] || GameData.languages['es'];
        let userMsg;
        if (type === 'peer-unavailable') {
            userMsg = (texts.ROOM_NOT_FOUND || 'Sala no encontrada. Verifica el código.');
        } else if (type === 'unavailable-id') {
            // A generated code collided: try another one before bothering the host.
            if (pendingAutoCode && autoCodeRetries < 3) {
                autoCodeRetries++;
                startCreate(randomRoomCode());
                return;
            }
            userMsg = (texts.ROOM_CODE_TAKEN || 'Ese código ya está en uso. Elige otro.');
        } else if (type === 'network' || type === 'server-error') {
            userMsg = (texts.CONNECTION_ERROR || 'Error de red. Verifica tu conexión.');
        } else {
            userMsg = msg || (texts.CONNECTION_ERROR || 'Error de conexión.');
        }
        // Only a failed attempt made from the menu resets the screen; an error
        // in the middle of a game must not kick everybody back to the menu.
        if (document.getElementById('main-menu').classList.contains('active')) {
            failLobbyAttempt(userMsg);
        } else {
            showNotification(userMsg);
        }
    };
}

function sendChat() {
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    sendActionToHost({ action: 'CHAT', text });
}

/* ========== Property management modal ========== */
function promptManageLocal(cellIndex, silent) {
    const cell = GameData.board[cellIndex];
    if (!cell) return;
    manageCellIndex = cellIndex;
    pendingBuyCell = null;
    const texts = GameData.languages[currentLang];
    const myPlayer = gameState.players.find(p => p.id === myPeerId);
    const houses = gameState.houses[cellIndex] || 0;
    const mortgaged = !!gameState.mortgaged[cellIndex];

    document.getElementById('buy-prop-name').textContent = cell.name;
    const colorMap = {
        'brown': '#8B4513', 'lightblue': '#87CEEB', 'pink': '#FFC0CB', 'orange': '#FFA500',
        'red': '#FF0000', 'yellow': '#FFFF00', 'green': '#00FF00', 'darkblue': '#00008B'
    };
    document.getElementById('buy-card-header').style.backgroundColor = colorMap[cell.color] || '#333';

    document.getElementById('r0').textContent = cell.baseRent;
    document.getElementById('r1').textContent = cell.rent1;
    document.getElementById('r2').textContent = cell.rent2;
    document.getElementById('r3').textContent = cell.rent3;
    document.getElementById('r4').textContent = cell.rent4;
    document.getElementById('rh').textContent = cell.rentHotel;
    document.getElementById('hc').textContent = cell.houseCost;
    document.getElementById('mt').textContent = cell.mortgage;

    const houseTxt = houses >= 5 ? `🏨 ${texts.HOTEL}` : `${texts.HOUSES}: ${'🏠'.repeat(houses) || '0'}`;
    document.getElementById('manage-status').textContent = mortgaged ? `${houseTxt} — ${texts.MORTGAGED_STATE}` : houseTxt;

    const buildBtn = document.getElementById('btn-build-house');
    buildBtn.textContent = `➕ ${texts.BUILD_HOUSE} (${cell.houseCost} CG)`;
    buildBtn.disabled = mortgaged || houses >= 5 || !myPlayer || myPlayer.credits < cell.houseCost;

    const sellBtn = document.getElementById('btn-sell-house');
    sellBtn.textContent = `➖ ${texts.SELL_HOUSE} (+${Math.floor(cell.houseCost / 2)} CG)`;
    sellBtn.disabled = houses === 0;

    document.getElementById('btn-mortgage').disabled = mortgaged || houses > 0;

    const unmortBtn = document.getElementById('btn-unmortgage');
    unmortBtn.textContent = `🔓 ${texts.UNMORTGAGE} (${cell.mortgage} CG)`;
    unmortBtn.disabled = !mortgaged || !myPlayer || myPlayer.credits < cell.mortgage;

    document.getElementById('buy-section').classList.add('hidden');
    document.getElementById('manage-section').classList.remove('hidden');

    const modal = document.getElementById('buy-modal');
    modal.classList.remove('hidden');
    modal.style.display = 'block';
    if (!silent) Sound.tick();
}

function updateLanguageTexts() {
    const texts = GameData.languages[currentLang];
    document.getElementById('menu-title').textContent = texts.MENU_TITLE;
    document.getElementById('btn-create-game').textContent = texts.CREATE_GAME;
    document.getElementById('btn-join-game').textContent = texts.JOIN_GAME;
    document.getElementById('join-code').placeholder = texts.ROOM_CODE_PH;

    document.getElementById('panel-players-title').textContent = texts.PLAYERS;
    document.getElementById('btn-roll-dice').textContent = texts.ROLL_DICE;

    document.getElementById('panel-surprises-title').textContent = texts.SURPRISES;
    document.getElementById('panel-questions-title').textContent = texts.QUESTIONS;
    document.getElementById('btn-close-modal').textContent = texts.CLOSE;

    const surprisesDesc = document.getElementById('panel-surprises-desc');
    if (surprisesDesc) surprisesDesc.textContent = texts.SURPRISES_DESC;
    const questionsDesc = document.getElementById('panel-questions-desc');
    if (questionsDesc) questionsDesc.textContent = texts.QUESTIONS_DESC;

    document.getElementById('btn-start-game').textContent = texts.START_GAME;
    document.getElementById('btn-restart-game').textContent = texts.RESTART_GAME;
    const rematch = document.getElementById('btn-rematch');
    if (rematch) rematch.textContent = texts.RESTART_GAME;

    // New UI strings
    document.getElementById('btn-exit-game').textContent = texts.EXIT;
    document.getElementById('btn-pay-jail').textContent = texts.JAIL_PAY;
    document.getElementById('btn-manage-close').textContent = texts.CLOSE;
    document.getElementById('chat-input').placeholder = texts.CHAT_PH;
    document.getElementById('btn-return-menu').textContent = texts.RETURN_MENU;
    document.getElementById('btn-disconnect-return').textContent = texts.RETURN_MENU;
    document.getElementById('disconnect-title').textContent = texts.DISCONNECT_TITLE;
    document.getElementById('disconnect-msg').textContent = texts.DISCONNECT_MSG;
    document.getElementById('winner-title').textContent = texts.WINNER_TITLE;
    if (!document.getElementById('winner-modal').classList.contains('hidden')) {
        const w = gameState.players.find(p => p.id === gameState.winnerId) || gameState.players[0] || null;
        document.getElementById('winner-text').textContent = w ? `${w.name} ${texts.WINS_GAME}` : '';
    }

    // Modal buy texts
    const labelRent = document.getElementById('label-rent');
    if (labelRent) {
        labelRent.textContent = texts.LABEL_RENT;
        document.getElementById('label-h1').textContent = texts.LABEL_H1;
        document.getElementById('label-h2').textContent = texts.LABEL_H2;
        document.getElementById('label-h3').textContent = texts.LABEL_H3;
        document.getElementById('label-h4').textContent = texts.LABEL_H4;
        document.getElementById('label-hotel').textContent = texts.LABEL_HOTEL;
        document.getElementById('label-hc').textContent = texts.LABEL_HC;
        document.getElementById('label-mt').textContent = texts.LABEL_MT;
        document.getElementById('label-buy').textContent = texts.LABEL_BUY;
        document.getElementById('label-pass').textContent = texts.LABEL_PASS;
    }
}

function renderBoard() {
    const boardEl = document.getElementById('astropoly-board');
    boardEl.innerHTML = '';

    const posMap = [
        { r: 1, c: 1 }, { r: 1, c: 2 }, { r: 1, c: 3 }, { r: 1, c: 4 }, { r: 1, c: 5 }, { r: 1, c: 6 }, { r: 1, c: 7 }, { r: 1, c: 8 },
        { r: 2, c: 8 }, { r: 3, c: 8 }, { r: 4, c: 8 }, { r: 5, c: 8 }, { r: 6, c: 8 }, { r: 7, c: 8 },
        { r: 8, c: 8 }, { r: 8, c: 7 }, { r: 8, c: 6 }, { r: 8, c: 5 }, { r: 8, c: 4 }, { r: 8, c: 3 }, { r: 8, c: 2 }, { r: 8, c: 1 },
        { r: 7, c: 1 }, { r: 6, c: 1 }, { r: 5, c: 1 }, { r: 4, c: 1 }, { r: 3, c: 1 }, { r: 2, c: 1 }
    ];

    GameData.board.forEach((cell, i) => {
        const div = document.createElement('div');
        div.className = `board-cell custom-cell-${i}`;
        if (cell.type === 'corner') div.classList.add('corner');
        if (cell.color) div.classList.add(`property-${cell.color}`);

        div.style.gridRow = posMap[i].r;
        div.style.gridColumn = posMap[i].c;

        div.innerHTML = `<strong>${cell.name}</strong>`;
        if (cell.price) div.innerHTML += `<br/><small>${cell.price} CG</small>`;

        const tokensArea = document.createElement('div');
        tokensArea.className = 'tokens-area';
        tokensArea.id = `cell-tokens-${i}`;
        tokensArea.style.position = 'absolute';
        tokensArea.style.width = '100%';
        tokensArea.style.height = '100%';
        tokensArea.style.display = 'flex';
        tokensArea.style.flexWrap = 'wrap';
        tokensArea.style.justifyContent = 'center';
        tokensArea.style.alignContent = 'center';

        div.appendChild(tokensArea);
        boardEl.appendChild(div);

        // Click on your own property -> manage modal
        div.addEventListener('click', () => {
            if (!gameState.started || gameState.gameOver) return;
            if (gameState.properties[i] === myPeerId) promptManageLocal(i);
        });
    });
}

function updateGameUI(state) {
    if (!state || !state.players) return;
    const texts = GameData.languages[currentLang];

    // Winner modal
    const wm = document.getElementById('winner-modal');
    if (state.gameOver) {
        const w = state.players.find(p => p.id === state.winnerId) || state.players[0] || null;
        document.getElementById('winner-title').textContent = texts.WINNER_TITLE;
        document.getElementById('winner-text').textContent = w ? `${w.name} ${texts.WINS_GAME}` : '';
        wm.classList.remove('hidden');
        if (!window._winnerShown) { window._winnerShown = true; Sound.win(); }
    } else {
        wm.classList.add('hidden');
        window._winnerShown = false;
    }

    // Update players list
    const list = document.getElementById('players-list');
    list.innerHTML = '';

    // Clear old token indicators, ownership markers, houses and manage-cursors
    document.querySelectorAll('.tokens-area').forEach(el => el.innerHTML = '');
    document.querySelectorAll('.property-owner').forEach(el => el.remove());
    document.querySelectorAll('.houses-indicator').forEach(el => el.remove());
    document.querySelectorAll('.board-cell.my-property').forEach(el => el.classList.remove('my-property'));

    if (window.playerTokens) {
        Object.values(window.playerTokens).forEach(t => t.style.display = 'none');
    } else {
        window.playerTokens = {};
    }

    let myTurn = false;
    const currentTurnId = state.players[state.turnIndex]?.id;

    // Ownership markers + houses + mortgage
    for (const [cellIndex, ownerId] of Object.entries(state.properties)) {
        const ownerPlayer = state.players.find(p => p.id === ownerId);
        const cellTokens = document.getElementById(`cell-tokens-${cellIndex}`);
        if (!ownerPlayer || !cellTokens) continue;

        const div = document.createElement('div');
        div.className = 'property-owner';
        const idx = parseInt(cellIndex);
        if (idx <= 7) div.classList.add('owner-bottom');
        else if (idx <= 13) div.classList.add('owner-left');
        else if (idx <= 21) div.classList.add('owner-top');
        else div.classList.add('owner-right');
        div.style.backgroundColor = ownerPlayer.color;
        div.style.boxShadow = `0 0 10px ${ownerPlayer.color}`;
        cellTokens.parentElement.appendChild(div);

        const cellEl = cellTokens.parentElement;
        if (ownerId === myPeerId) cellEl.classList.add('my-property');

        const houses = state.houses[cellIndex] || 0;
        if (houses > 0 || state.mortgaged[cellIndex]) {
            const hc = document.createElement('div');
            hc.className = 'houses-indicator';
            if (houses >= 5) {
                const s = document.createElement('span');
                s.className = 'hotel-icon';
                s.textContent = '🏨';
                hc.appendChild(s);
            } else {
                for (let k = 0; k < houses; k++) {
                    const s = document.createElement('span');
                    s.className = 'house-icon';
                    hc.appendChild(s);
                }
            }
            if (state.mortgaged[cellIndex]) {
                const t = document.createElement('span');
                t.className = 'mortgage-tag';
                t.textContent = 'M';
                hc.appendChild(t);
            }
            cellEl.appendChild(hc);
        }
    }

    state.players.forEach((p, index) => {
        const li = document.createElement('li');
        li.className = 'player-item';
        if (index === state.turnIndex) li.classList.add('active-turn');
        if (p.id === myPeerId && p.id === currentTurnId) myTurn = true;

        const safeName = escapeHtml(p.name);
        const safeId = escapeHtml(p.id);
        const kickBtn = (isHost && p.id !== myPeerId && !state.gameOver) ? `<button class="btn-kick" data-id="${safeId}">${escapeHtml(texts.KICK || "KICK")}</button>` : '';
        const jailBadge = p.jailTurns > 0 ? `<span class="jail-badge">🔒${p.jailTurns}</span>` : '';

        li.innerHTML = `
            <div style="display:flex; align-items:center;">
                <span class="color-indicator" style="background:${p.color};"></span>
                <strong>${safeName}</strong> ${jailBadge}
                ${kickBtn}
            </div>
            <div>${p.credits} CG</div>
        `;
        list.appendChild(li);

        // Animate or teleport token
        let tokenEl = window.playerTokens[p.id];
        if (!tokenEl) {
            tokenEl = document.createElement('div');
            tokenEl.className = 'player-token animated-token';
            tokenEl.style.backgroundColor = p.color;
            tokenEl.style.boxShadow = `0 0 10px ${p.color}, inset 0 0 5px white`;
            tokenEl.title = p.name;
            window.playerTokens[p.id] = tokenEl;
        }
        tokenEl.style.display = 'block';

        const cellEl = document.querySelector(`.custom-cell-${p.position}`);
        if (cellEl) {
            cellEl.appendChild(tokenEl);
            const ox = (index % 3) * 6 - 6;
            const oy = Math.floor(index / 3) * 6 - 6;
            tokenEl.style.left = `calc(50% + ${ox}px)`;
            tokenEl.style.top = `calc(50% + ${oy}px)`;
            tokenEl.style.transform = 'translate(-50%, -50%)';
        }
    });

    // Handle kick clicks
    document.querySelectorAll('.btn-kick').forEach(btn => {
        btn.onclick = (e) => {
            const pid = e.target.dataset.id;
            if (confirm(GameData.languages[currentLang].KICK + '?')) {
                Sound.kick();
                sendActionToHost({ action: 'KICK_PLAYER', playerId: pid });
            }
        };
    });

    // Update buttons
    const btnDice = document.getElementById('btn-roll-dice');
    const btnStart = document.getElementById('btn-start-game');
    const btnRestart = document.getElementById('btn-restart-game');

    if (isHost) {
        if (!state.started) {
            btnStart.classList.remove('hidden');
            btnStart.disabled = state.players.length < 2;
            btnRestart.classList.add('hidden');
        } else {
            btnStart.classList.add('hidden');
            btnRestart.classList.remove('hidden');
        }
    } else {
        btnStart.classList.add('hidden');
        btnRestart.classList.add('hidden');
    }

    const buyModalOpen = !document.getElementById('buy-modal').classList.contains('hidden');
    const cardModalOpen = !document.getElementById('card-modal').classList.contains('hidden');
    // A purchase prompt blocks the roll; the manage panel does not.
    const blocksTurn = buyModalOpen && manageCellIndex === null;

    if (state.started && myTurn && !blocksTurn && !cardModalOpen && !state.hasRolled && !state.gameOver) {
        btnDice.disabled = false;
    } else {
        btnDice.disabled = true;
    }

    // Dice display (host-authoritative result)
    const diceEl = document.getElementById('dice-result');
    if (state.lastDice) {
        const d1 = state.lastDice[0];
        const d2 = state.lastDice[1];
        const key = d1 + ':' + d2;
        if (window._lastDiceKey !== key) {
            window._lastDiceKey = key;
            if (d1 === d2) showNotification(texts.DOUBLES);
        }
        diceEl.textContent = `${d1} + ${d2} = ${d1 + d2}`;
    }

    // Jail controls
    const jailControls = document.getElementById('jail-controls');
    const me = state.players.find(p => p.id === myPeerId);
    if (state.started && myTurn && me && me.jailTurns > 0 && !state.gameOver) {
        jailControls.classList.remove('hidden');
        document.getElementById('jail-status').textContent = texts.JAIL_MSG.replace('{n}', me.jailTurns);
        document.getElementById('btn-pay-jail').disabled = me.credits < JAIL_FINE;
    } else {
        jailControls.classList.add('hidden');
    }

    // Refresh the open manage modal with fresh state (or close it if ownership was lost)
    if (manageCellIndex !== null && buyModalOpen) {
        if (gameState.properties[manageCellIndex] !== myPeerId) {
            document.getElementById('buy-modal').classList.add('hidden');
            manageCellIndex = null;
            pendingBuyCell = null;
        } else {
            promptManageLocal(manageCellIndex, true);
        }
    }
}

function showCardLocal(card) {
    const texts = GameData.languages[currentLang];
    const modal = document.getElementById('card-modal');
    modal.classList.remove('hidden');

    document.getElementById('btn-roll-dice').disabled = true;

    const cardTitle = card.title[currentLang] || card.title['es'];
    const cardText = card.text[currentLang] || card.text['es'];

    document.getElementById('modal-card-title').textContent = cardTitle;
    document.getElementById('modal-card-text').textContent = cardText;
    document.getElementById('modal-answer-text').classList.add('hidden');
    document.getElementById('btn-reveal-answer').classList.add('hidden');
    document.getElementById('btn-correct').classList.add('hidden');
    document.getElementById('btn-incorrect').classList.add('hidden');

    if (card.isQuestion) {
        document.getElementById('btn-close-modal').classList.add('hidden');
        document.getElementById('modal-answer-text').textContent = (texts.ANSWER || "ANSWER: ") + (card.answer[currentLang] || card.answer['es']);

        if (isHost) {
            document.getElementById('btn-reveal-answer').classList.remove('hidden');
            document.getElementById('btn-reveal-answer').textContent = texts.REVEAL_ANSWER || "REVEAL ANSWER";
        } else {
            document.getElementById('modal-card-text').innerHTML += `<br><br><small style='color:var(--neon-cyan)'>Esperando decisión del anfitrión...</small>`;
        }

        switch (currentLang) {
            case 'en':
            case 'fr':
                document.getElementById('btn-correct').textContent = 'CORRECT';
                document.getElementById('btn-incorrect').textContent = 'INCORRECT';
                break;
            default:
                document.getElementById('btn-correct').textContent = 'CORRECTO';
                document.getElementById('btn-incorrect').textContent = 'INCORRECTO';
        }
        Sound.question();
    } else {
        document.getElementById('btn-close-modal').classList.remove('hidden');
        document.getElementById('btn-correct').classList.add('hidden');
        document.getElementById('btn-incorrect').classList.add('hidden');
        Sound.card();
    }
}
