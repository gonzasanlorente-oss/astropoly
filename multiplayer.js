let peer = null;
let conn = null; // for clients
let conns = [];  // for host
let isHost = false;
let myPeerId = null;
let peerClosedByUs = false;
let peerReconnectAttempts = 0;
let joinTimeoutId = null;
const PEER_MAX_RECONNECT = 3;

const gameState = {
    players: [],
    turnIndex: 0,
    started: false,
    hasRolled: false,
    jailAction: null,
    properties: {},
    houses: {},
    mortgaged: {},
    consecutiveDoubles: 0,
    extraRoll: false,
    skipNextAdvance: false,
    gameOver: false,
    winnerId: null,
    lastDice: null,
    pendingBuy: null,
    usedSurpriseIds: [],
    usedQuestionIds: []
};

const JAIL_CELL = 14;
const JAIL_FINE = 50;

function advanceTurn() {
    if (gameState.players.length === 0) return;
    gameState.pendingBuy = null;
    if (gameState.skipNextAdvance) {
        // The current player was removed mid-turn: the next player (already at
        // turnIndex) takes the turn without advancing again.
        gameState.skipNextAdvance = false;
        gameState.hasRolled = false;
        gameState.extraRoll = false;
        return;
    }
    gameState.turnIndex = (gameState.turnIndex + 1) % gameState.players.length;
    gameState.hasRolled = false;
    gameState.extraRoll = false;
}

// After resolving a landing: if the mover rolled doubles they roll again,
// otherwise the turn passes to the next player.
function maybeAdvanceTurn() {
    if (gameState.extraRoll) {
        gameState.extraRoll = false;
        gameState.hasRolled = false;
        gameState.skipNextAdvance = false;
        gameState.pendingBuy = null;
    } else {
        advanceTurn(); // also clears pendingBuy
    }
}

// Colors for 6 players
const playerColors = ['#ff3333', '#3366ff', '#33ff33', '#ffff33', '#ff00ff', '#00ffff'];

// WebRTC Config for peer-to-peer discovery
const peerConfig = {
    config: {
        // Optional TURN relay: define window.ASTROPOLY_ICE_SERVERS before this
        // script loads to add your own TURN credentials. Without TURN only
        // direct (STUN) connections are possible, and restrictive networks
        // (mobile data, school/office Wi-Fi, symmetric NAT) cannot connect.
        'iceServers': (Array.isArray(window.ASTROPOLY_ICE_SERVERS) && window.ASTROPOLY_ICE_SERVERS.length)
            ? window.ASTROPOLY_ICE_SERVERS
            : [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun2.l.google.com:19302' },
            { urls: 'stun:stun3.l.google.com:19302' },
            { urls: 'stun:stun4.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' }
        ]
    }
};

// Closes the signaling socket and every data connection. Used when leaving a
// game and before retrying a create/join attempt that failed.
function closePeer() {
    peerClosedByUs = true;
    peerReconnectAttempts = 0;
    clearTimeout(joinTimeoutId);
    joinTimeoutId = null;
    if (conn) { try { conn.close(); } catch (e) { } conn = null; }
    conns.forEach(c => { try { c.close(); } catch (e) { } });
    conns = [];
    if (peer) { try { peer.destroy(); } catch (e) { } peer = null; }
}

function initPeer(onOpenCb, onDataCb, onConnectionCb, customId = null) {
    closePeer(); // never keep a previous signaling socket around
    peerClosedByUs = false;
    peerReconnectAttempts = 0;
    peer = customId ? new Peer(customId, peerConfig) : new Peer(peerConfig);
    peer.on('open', (id) => {
        myPeerId = id;
        peerReconnectAttempts = 0;
        onOpenCb(id);
    });

    // The broker socket drops on flaky networks. Without reconnecting, the room
    // stays open but nobody can find it anymore, so retry with backoff.
    peer.on('disconnected', () => {
        if (peerClosedByUs || !peer) return;
        if (peerReconnectAttempts >= PEER_MAX_RECONNECT) {
            if (window.onPeerErrorLocal) window.onPeerErrorLocal('network', 'reconnect failed');
            return;
        }
        peerReconnectAttempts++;
        setTimeout(() => {
            if (!peer || peerClosedByUs || peer.destroyed) return;
            try { peer.reconnect(); } catch (e) { console.error('Peer reconnect failed:', e); }
        }, 1000 * peerReconnectAttempts);
    });

    peer.on('error', (err) => {
        console.error('Peer error:', err);
        if (window.onPeerErrorLocal) {
            window.onPeerErrorLocal((err && err.type) || 'unknown', (err && err.message) || '');
        } else if (window.showNotificationLocal) {
            window.showNotificationLocal('Error de conexión: ' + err.type);
        }
    });

    peer.on('connection', (connection) => {
        if (!isHost) return;
        connection._lastSeen = Date.now();
        if (gameState.players.length >= 6) {
            connection.on('open', () => {
                connection.send({ type: 'ERROR', code: 'ROOM_FULL' });
                setTimeout(() => connection.close(), 1000);
            });
            return;
        }
        conns.push(connection);
        connection.on('data', (data) => {
            connection._lastSeen = Date.now();
            if (data.type === 'ACTION') handleAction(data, connection.peer);
        });
        connection.on('open', () => {
            connection._lastSeen = Date.now();
            onConnectionCb(connection.peer);
            addPlayerBase(connection.peer, `Gamer ${gameState.players.length + 1}`);
            broadcastState();
        });
    });
}

function joinGame(hostId, onDataCb, onJoinSuccess) {
    if (!peer) return;
    let voluntarilyLeft = false;
    let opened = false;
    let failedReported = false;
    let iceWatch = null;

    const reportFailure = (reason) => {
        if (failedReported || opened || peerClosedByUs) return;
        failedReported = true;
        clearTimeout(joinTimeoutId);
        joinTimeoutId = null;
        clearInterval(iceWatch);
        try { if (conn) conn.close(); } catch (e) { }
        if (window.onJoinFailedLocal) window.onJoinFailedLocal(reason);
    };
    conn = peer.connect(hostId);
    // A blocked NAT/firewall leaves the handshake pending forever: fail with a
    // clear message instead of hanging on "Conectando..." indefinitely.
    joinTimeoutId = setTimeout(() => reportFailure('join-timeout'), 15000);
    conn.on('error', () => reportFailure('connection'));
    // Tell "blocked network" apart from "wrong room code": when ICE fails the two
    // devices cannot reach each other and only a TURN relay can fix it.
    iceWatch = setInterval(() => {
        if (!conn) { clearInterval(iceWatch); return; }
        const pc = conn.peerConnection;
        if (!pc) return;
        clearInterval(iceWatch);
        pc.addEventListener('iceconnectionstatechange', () => {
            if (pc.iceConnectionState === 'failed') reportFailure('ice-failed');
        });
    }, 250);
    setTimeout(() => clearInterval(iceWatch), 30000);
    conn.on('open', () => {
        if (failedReported) { try { conn.close(); } catch (e) { } return; }
        opened = true;
        clearTimeout(joinTimeoutId);
        joinTimeoutId = null;
        clearInterval(iceWatch);
        onJoinSuccess();
    });
    conn.on('data', (data) => {
        if (data.type === 'STATE_UPDATE') {
            Object.assign(gameState, data.state);
            onDataCb(data.state);
        } else if (data.type === 'PROMPT_BUY') {
            if (window.promptBuyLocal) window.promptBuyLocal(data.cellIndex, data.price);
        } else if (data.type === 'NOTIFICATION') {
            if (window.showNotificationLocal) window.showNotificationLocal(data.message);
        } else if (data.type === 'CARD_DRAWN') {
            if (window.showCardLocal) window.showCardLocal(data.card, data.player);
        } else if (data.type === 'ANSWER_REVEALED') {
            const el = document.getElementById('modal-answer-text');
            if (el) el.classList.remove('hidden');
        } else if (data.type === 'CLOSE_CARD') {
            document.getElementById('card-modal').classList.add('hidden');
        } else if (data.type === 'CHAT') {
            if (window.onChatLocal) window.onChatLocal(data);
        } else if (data.type === 'PING') {
            if (conn && conn.open) conn.send({ type: 'PONG' });
        } else if (data.type === 'ERROR') {
            voluntarilyLeft = true;
            const texts = GameData.languages[window.currentLang || 'es'];
            if (data.code === 'ROOM_FULL') alert(texts.ERROR_FULL);
            if (data.code === 'KICKED') alert(texts.KICKED_MSG);
            location.reload();
        }
    });
    conn.on('close', function () {
        if (conn !== this) return;               // already replaced/closed
        if (!opened) { reportFailure('closed'); return; }
        if (voluntarilyLeft) return;             // we left on purpose
        if (window.showDisconnectLocal) window.showDisconnectLocal();
    });
}

function broadcastState() {
    if (!isHost) return;
    conns.forEach(c => {
        if (c.open) {
            c.send({ type: 'STATE_UPDATE', state: gameState });
        }
    });
    if (window.updateGameUI) window.updateGameUI(gameState);
}

function addPlayerBase(id, name) {
    if (gameState.players.length >= 6) return;
    if (gameState.players.some(p => p.id === id)) return;
    const availableColor = playerColors.find(c => !gameState.players.some(p => p.color === c)) || playerColors[gameState.players.length % playerColors.length];
    gameState.players.push({
        id: id,
        name: name,
        color: availableColor,
        position: 0,
        credits: 1000,
        properties: [],
        jailTurns: 0,
        gifts: []
    });
}

function sendActionToHost(actionData) {
    if (isHost) {
        handleAction(actionData, myPeerId);
    } else if (conn && conn.open) {
        conn.send({ type: 'ACTION', ...actionData });
    }
}

function notifyAll(msg) {
    conns.forEach(c => {
        if (c.open) c.send({ type: 'NOTIFICATION', message: msg });
    });
    if (window.showNotificationLocal) window.showNotificationLocal(msg);
}

function calcRent(cell, houses) {
    if (houses >= 5) return cell.rentHotel || cell.baseRent || 10;
    if (houses === 4) return cell.rent4 || cell.baseRent || 10;
    if (houses === 3) return cell.rent3 || cell.baseRent || 10;
    if (houses === 2) return cell.rent2 || cell.baseRent || 10;
    if (houses === 1) return cell.rent1 || cell.baseRent || 10;
    return cell.baseRent || Math.floor((cell.price || 0) / 5) || 10;
}

function sendToJail(player) {
    player.position = JAIL_CELL;
    player.jailTurns = 3;
    gameState.consecutiveDoubles = 0;
    gameState.extraRoll = false;
    gameState.pendingBuy = null;
    notifyAll(`${player.name} va a la cárcel espacial 🔒`);
}

function promptBuyTo(player) {
    const cell = GameData.board[player.position];
    gameState.pendingBuy = { playerId: player.id, cellIndex: player.position };
    conns.forEach(c => {
        if (c.peer === player.id && c.open) c.send({ type: 'PROMPT_BUY', cellIndex: player.position, price: cell.price });
    });
    if (player.id === myPeerId && window.promptBuyLocal) window.promptBuyLocal(player.position, cell.price);
}

// Removes a player, frees their properties and handles turn/gameOver bookkeeping.
function removePlayerById(targetId, msg) {
    gameState.pendingBuy = null; // any removal invalidates a pending purchase
    const idx = gameState.players.findIndex(p => p.id === targetId);
    if (idx === -1) return;
    for (const [ci, owner] of Object.entries(gameState.properties)) {
        if (owner === targetId) {
            delete gameState.properties[ci];
            delete gameState.houses[ci];
            delete gameState.mortgaged[ci];
        }
    }
    if (idx < gameState.turnIndex) {
        gameState.turnIndex--;
    } else if (idx === gameState.turnIndex) {
        gameState.hasRolled = false;
        gameState.extraRoll = false;
        gameState.consecutiveDoubles = 0;
    }
    const [removed] = gameState.players.splice(idx, 1);
    if (msg) notifyAll(msg);
    if (gameState.players.length <= 1) {
        gameState.gameOver = true;
        gameState.winnerId = gameState.players[0]?.id || null;
        const w = gameState.players[0];
        if (w) notifyAll(`${w.name} GANA LA PARTIDA 🏆`);
    } else if (gameState.players.length > 0) {
        gameState.turnIndex = gameState.turnIndex % gameState.players.length;
    } else {
        gameState.turnIndex = 0;
    }
    return removed;
}

function checkBankruptcy(player) {
    if (!gameState.players.includes(player)) return false;
    if (player.credits >= 0) return false;
    removePlayerById(player.id, `${player.name} ha quebrado y sale de la partida 💥`);
    return true;
}

// Moves a player `steps` forward and resolves the landing (buy prompt, rent, cards...).
// Returns true if a modal is blocking the turn advance (buy prompt or card).
function moveAndLand(player, steps) {
    const oldPos = player.position;
    player.position = (player.position + steps) % 28;
    if (player.position < oldPos) player.credits += 100;

    const cell = GameData.board[player.position];
    if (!cell) return false;

    if (cell.type === 'property' || cell.type === 'station') {
        const ownerId = gameState.properties[player.position];
        const mortgaged = !!gameState.mortgaged[player.position];
        if (!ownerId && !mortgaged && player.credits >= cell.price) {
            promptBuyTo(player);
            return true;
        } else if (ownerId && ownerId !== player.id && !mortgaged) {
            const ownerPlayer = gameState.players.find(p => p.id === ownerId);
            const houses = gameState.houses[player.position] || 0;
            const rent = calcRent(cell, houses);
            player.credits -= rent;
            if (ownerPlayer) ownerPlayer.credits += rent;
            notifyAll(`${player.name} pagó ${rent} CG a ${ownerPlayer ? ownerPlayer.name : 'el Banco'}`);
            // Bankrupt: the next player is already current, so signal the caller to skip the advance.
            return checkBankruptcy(player);
        }
    } else if (cell.type === 'action') {
        if (cell.subType === 'surprise') {
            let available = GameData.surprises.filter(s => !gameState.usedSurpriseIds.includes(s.id));
            if (available.length === 0) { gameState.usedSurpriseIds = []; available = GameData.surprises; }
            const card = available[Math.floor(Math.random() * available.length)];
            gameState.usedSurpriseIds.push(card.id);
            const removed = applyCard(player, card);
            if (removed) gameState.skipNextAdvance = true;
            if (window.showCardLocal) window.showCardLocal(card);
            conns.forEach(c => { if (c.open) c.send({ type: 'CARD_DRAWN', card: card, player: player.name }); });
            return true;
        } else if (cell.subType === 'question') {
            let available = GameData.questions.filter(q => !gameState.usedQuestionIds.includes(q.id));
            if (available.length === 0) { gameState.usedQuestionIds = []; available = GameData.questions; }
            const card = available[Math.floor(Math.random() * available.length)];
            gameState.usedQuestionIds.push(card.id);
            card.isQuestion = true;
            if (window.showCardLocal) window.showCardLocal(card);
            conns.forEach(c => { if (c.open) c.send({ type: 'CARD_DRAWN', card: card, player: player.name }); });
            return true;
        }
    } else if (cell.type === 'corner' && cell.subType === 'jail') {
        sendToJail(player);
        return false;
    }
    return false;
}

function applyCard(player, card) {
    if (card.type === 'jail') {
        sendToJail(player);
        return false;
    }
    if (card.delta) player.credits += card.delta;
    if (card.type === 'gift') player.gifts.push(card);
    return checkBankruptcy(player);
}

// Host-side move resolution. Called by the host with dice it rolled itself
// (action 'ROLL'); not reachable directly from clients, so dice cannot be cheated.
function processMove(player, d1, d2) {
    if (gameState.hasRolled || gameState.gameOver) return;
    if (gameState.players[gameState.turnIndex]?.id !== player.id) return;
    gameState.hasRolled = true;
    d1 = Math.min(6, Math.max(1, d1 | 0));
    d2 = Math.min(6, Math.max(1, d2 | 0));
    const steps = d1 + d2;
    const isDouble = d1 === d2;

    if (player.jailTurns > 0) {
        // Trying to escape jail
        if (isDouble) {
            player.jailTurns = 0;
            notifyAll(`${player.name} sacó DOBLES y salió de la cárcel 🎉`);
            const triggered = moveAndLand(player, steps);
            if (!gameState.players.includes(player)) {
                gameState.extraRoll = false;
                gameState.consecutiveDoubles = 0;
                broadcastState();
                return;
            }
            if (!triggered) maybeAdvanceTurn();
        } else {
            player.jailTurns--;
            if (player.jailTurns <= 0) {
                player.credits -= JAIL_FINE;
                player.jailTurns = 0;
                notifyAll(`${player.name} pagó ${JAIL_FINE} CG tras 3 intentos y salió de la cárcel`);
                checkBankruptcy(player);
                if (!gameState.players.includes(player)) { broadcastState(); return; }
                const triggered = moveAndLand(player, steps);
                if (!triggered) maybeAdvanceTurn();
            } else {
                notifyAll(`${player.name} sigue en la cárcel (${player.jailTurns} intento(s) restante(s))`);
                advanceTurn();
                broadcastState();
                return;
            }
        }
    } else {
        // Classic rule: on the 3rd consecutive double, go straight to jail (no move)
        if (isDouble) {
            gameState.consecutiveDoubles++;
            if (gameState.consecutiveDoubles >= 3) {
                gameState.consecutiveDoubles = 0;
                sendToJail(player);
                advanceTurn();
                broadcastState();
                return;
            }
            gameState.extraRoll = true;
        } else {
            gameState.consecutiveDoubles = 0;
            gameState.extraRoll = false;
        }
        const triggered = moveAndLand(player, steps);
        if (!gameState.players.includes(player)) {
            gameState.extraRoll = false;
            gameState.consecutiveDoubles = 0;
            broadcastState();
            return;
        }
        if (!triggered) maybeAdvanceTurn();
    }
    broadcastState();
}

function handleAction(data, senderId) {
    if (!isHost) return;
    const player = gameState.players.find(p => p.id === senderId);
    if (!player) return;

    if (data.action === 'ROLL') {
        // Host-authoritative dice: the client only asks to roll; the HOST rolls
        // and broadcasts the result, so players cannot cheat with forced dice.
        if (gameState.hasRolled || gameState.gameOver) return;
        if (gameState.players[gameState.turnIndex]?.id !== senderId) return;
        const d1 = 1 + Math.floor(Math.random() * 6);
        const d2 = 1 + Math.floor(Math.random() * 6);
        gameState.lastDice = [d1, d2];
        processMove(player, d1, d2);

    } else if (data.action === 'BUY' || data.action === 'PASS') {
        // Only the player holding the active purchase prompt may resolve it.
        // Otherwise a malicious client could spam PASS to force-advance (skip) turns.
        const pb = gameState.pendingBuy;
        if (!pb || pb.playerId !== senderId) return;
        gameState.pendingBuy = null;
        if (data.action === 'BUY' && pb.cellIndex === data.cellIndex) {
            const cell = GameData.board[data.cellIndex];
            if (cell && !gameState.properties[data.cellIndex] && !gameState.mortgaged[data.cellIndex] && player.credits >= cell.price) {
                player.credits -= cell.price;
                gameState.properties[data.cellIndex] = senderId;
                notifyAll(`${player.name} compró ${cell.name}`);
            }
        }
        maybeAdvanceTurn();
        broadcastState();

    } else if (data.action === 'QUESTION_ANSWER') {
        if (senderId !== myPeerId) return; // only the host judges the answer
        const activePlayer = gameState.players[gameState.turnIndex];
        if (!activePlayer) return;
        const currentQuestion = GameData.questions.find(q => gameState.usedQuestionIds.includes(q.id) && q.id === gameState.usedQuestionIds[gameState.usedQuestionIds.length - 1]);
        const rwd = currentQuestion ? currentQuestion.reward : 50;
        const pnl = currentQuestion ? currentQuestion.penalty : -30;

        if (data.correct) {
            activePlayer.credits += rwd;
            notifyAll(`${activePlayer.name} +${rwd} CG! (Respuesta Correcta)`);
        } else {
            activePlayer.credits += pnl;
            notifyAll(`${activePlayer.name} ${pnl} CG. (Respuesta Incorrecta)`);
        }
        if (checkBankruptcy(activePlayer)) gameState.skipNextAdvance = true;
        maybeAdvanceTurn();
        broadcastState();
        conns.forEach(c => { if (c.open) c.send({ type: 'CLOSE_CARD' }); });

    } else if (data.action === 'NEXT_TURN') {
        // Idempotent: only resolve the turn if it's still pending (avoids double
        // advances when several clients close the same card modal).
        if (!gameState.hasRolled && !gameState.skipNextAdvance) return;
        maybeAdvanceTurn();
        broadcastState();
        conns.forEach(c => { if (c.open) c.send({ type: 'CLOSE_CARD' }); });
        if (typeof document !== 'undefined') {
            const cm = document.getElementById('card-modal');
            if (cm) cm.classList.add('hidden');
        }

    } else if (data.action === 'PAY_JAIL') {
        if (player.jailTurns > 0) {
            if (player.credits >= JAIL_FINE) {
                player.credits -= JAIL_FINE;
                player.jailTurns = 0;
                gameState.hasRolled = false;
                notifyAll(`${player.name} pagó ${JAIL_FINE} CG y salió de la cárcel`);
            } else {
                notifyAll(`${player.name} no tiene créditos suficientes para pagar`);
            }
        }
        broadcastState();

    } else if (data.action === 'BUILD_HOUSE') {
        const cell = GameData.board[data.cellIndex];
        if (cell && gameState.properties[data.cellIndex] === senderId && !gameState.mortgaged[data.cellIndex]) {
            const houses = gameState.houses[data.cellIndex] || 0;
            if (houses < 5 && player.credits >= cell.houseCost) {
                player.credits -= cell.houseCost;
                gameState.houses[data.cellIndex] = houses + 1;
                notifyAll(`${player.name} construyó ${houses + 1 === 5 ? 'un HOTEL' : 'una casa'} en ${cell.name}`);
                checkBankruptcy(player);
            } else {
                notifyAll(`${player.name} no puede construir en ${cell.name}`);
            }
        }
        broadcastState();

    } else if (data.action === 'SELL_HOUSE') {
        const cell = GameData.board[data.cellIndex];
        if (cell && gameState.properties[data.cellIndex] === senderId) {
            const houses = gameState.houses[data.cellIndex] || 0;
            if (houses > 0) {
                gameState.houses[data.cellIndex] = houses - 1;
                player.credits += Math.floor(cell.houseCost / 2);
                notifyAll(`${player.name} vendió una casa en ${cell.name}`);
            }
        }
        broadcastState();

    } else if (data.action === 'MORTGAGE') {
        const cell = GameData.board[data.cellIndex];
        if (cell && gameState.properties[data.cellIndex] === senderId && !gameState.mortgaged[data.cellIndex]) {
            const houses = gameState.houses[data.cellIndex] || 0;
            if (houses === 0) {
                gameState.mortgaged[data.cellIndex] = true;
                player.credits += cell.mortgage;
                notifyAll(`${player.name} hipotecó ${cell.name} (+${cell.mortgage} CG)`);
            }
        }
        broadcastState();

    } else if (data.action === 'UNMORTGAGE') {
        const cell = GameData.board[data.cellIndex];
        if (cell && gameState.properties[data.cellIndex] === senderId && gameState.mortgaged[data.cellIndex]) {
            if (player.credits >= cell.mortgage) {
                player.credits -= cell.mortgage;
                delete gameState.mortgaged[data.cellIndex];
                notifyAll(`${player.name} deshipotecó ${cell.name}`);
            } else {
                notifyAll(`${player.name} no tiene créditos suficientes para deshipotecar`);
            }
        }
        broadcastState();

    } else if (data.action === 'CHAT') {
        const msg = { name: player.name, color: player.color, text: String(data.text || '').slice(0, 200) };
        conns.forEach(c => { if (c.open) c.send({ type: 'CHAT', ...msg }); });
        if (window.onChatLocal) window.onChatLocal(msg);

    } else if (data.action === 'START_GAME') {
        if (senderId !== myPeerId) return; // host only
        if (gameState.players.length < 2) return; // minimum 2 players
        gameState.lastDice = null;
        gameState.started = true;
        gameState.turnIndex = 0;
        gameState.hasRolled = false;
        gameState.extraRoll = false;
        gameState.skipNextAdvance = false;
        gameState.consecutiveDoubles = 0;
        gameState.gameOver = false;
        gameState.winnerId = null;
        broadcastState();

    } else if (data.action === 'RESTART_GAME') {
        if (senderId !== myPeerId) return; // host only
        gameState.lastDice = null;
        gameState.players.forEach(p => {
            p.position = 0;
            p.credits = 1000;
            p.properties = [];
            p.jailTurns = 0;
            p.gifts = [];
        });
        gameState.properties = {};
        gameState.houses = {};
        gameState.mortgaged = {};
        gameState.turnIndex = 0;
        gameState.hasRolled = false;
        gameState.extraRoll = false;
        gameState.skipNextAdvance = false;
        gameState.consecutiveDoubles = 0;
        gameState.gameOver = false;
        gameState.winnerId = null;
        gameState.started = false;
        gameState.usedSurpriseIds = [];
        gameState.usedQuestionIds = [];
        broadcastState();

    } else if (data.action === 'KICK_PLAYER') {
        if (senderId !== myPeerId) return; // host only
        const targetId = data.playerId;
        if (!gameState.players.find(p => p.id === targetId)) return;
        removePlayerById(targetId, null);
        const targetConn = conns.find(c => c.peer === targetId);
        if (targetConn) {
            targetConn.send({ type: 'ERROR', code: 'KICKED' });
            setTimeout(() => { try { targetConn.close(); } catch (e) { } }, 500);
            conns = conns.filter(c => c.peer !== targetId);
        }
        broadcastState();

    } else if (data.action === 'LEAVE') {
        removePlayerById(senderId, `${player.name} abandonó la partida`);
        const c = conns.find(x => x.peer === senderId);
        if (c) {
            try { c.close(); } catch (e) { }
            conns = conns.filter(x => x.peer !== senderId);
        }
        broadcastState();
    }
}

/* ===== Heartbeat / disconnection handling ===== */
let heartbeatTimer = null;

function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
        if (!isHost) return;
        const now = Date.now();
        const stale = conns.filter(c => c.open && now - (c._lastSeen || now) > 15000);
        stale.forEach(c => handleDisconnect(c.peer));
        conns.forEach(c => {
            if (c.open) c.send({ type: 'PING' });
        });
    }, 5000);
}

function stopHeartbeat() {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
}

function handleDisconnect(peerId) {
    const player = gameState.players.find(p => p.id === peerId);
    if (!player) return;
    removePlayerById(peerId, `${player.name} se ha desconectado`);
    const c = conns.find(x => x.peer === peerId);
    if (c) {
        try { c.close(); } catch (e) { }
        conns = conns.filter(x => x.peer !== peerId);
    }
    broadcastState();
}
