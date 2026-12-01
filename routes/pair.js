const { 
    giftedId,
    removeFile
} = require('../gift');
const { SESSION_PREFIX, GC_JID, BOT_REPO, WA_CHANNEL, MSG_FOOTER } = require('../config');
const { isConfigured, saveSession } = require('../gift/sessionStore');
const zlib = require('zlib');
const express = require('express');
const fs = require('fs');
const path = require('path');
let router = express.Router();
const pino = require("pino");
const { sendButtons } = require('gifted-btns');

let baileysPromise = null;
function loadBaileys() {
    if (!baileysPromise) {
        baileysPromise = import("@whiskeysockets/baileys");
    }
    return baileysPromise;
}

const sessionDir = path.join(__dirname, "session");

// Cleanup stale session dirs older than 10 minutes on startup
try {
    if (fs.existsSync(sessionDir)) {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const entry of fs.readdirSync(sessionDir)) {
            try {
                const p = path.join(sessionDir, entry);
                if (fs.statSync(p).isDirectory() && fs.statSync(p).mtimeMs < cutoff) {
                    fs.rmSync(p, { recursive: true, force: true });
                }
            } catch (_) {}
        }
    }
} catch (_) {}

async function getWaVersion(fetchLatestWaWebVersion, fetchLatestBaileysVersion) {
    try {
        if (typeof fetchLatestWaWebVersion === 'function') {
            const res = await fetchLatestWaWebVersion({});
            if (res?.isLatest && res?.version) return res.version;
        }
    } catch (_) {}
    try {
        const res = await fetchLatestBaileysVersion();
        if (res?.version) return res.version;
    } catch (_) {}
    return undefined;
}

router.get('/', async (req, res) => {
    const id = giftedId();
    let num = (req.query.number || '').replace(/[^0-9]/g, '');
    const sessionType = (req.query.type || 'short').toLowerCase();

    if (!num || num.length < 7 || num.length > 15) {
        return res.status(400).json({ code: "Invalid phone number" });
    }

    const baileys = await loadBaileys();
    const giftedConnect = baileys.default || baileys.makeWASocket;
    const {
        useMultiFileAuthState,
        delay,
        fetchLatestBaileysVersion,
        fetchLatestWaWebVersion,
        makeCacheableSignalKeyStore,
        Browsers,
        DisconnectReason
    } = baileys;

    let responseSent = false;
    let sessionCleanedUp = false;
    let pairingDone = false;
    let pairingRequested = false;
    let aborted = false;
    let reconnectCount = 0;
    const MAX_RECONNECTS = 10;
    let activeSocket = null;
    let pairTimeout = null;

    function sendErrorResponse(status, message) {
        if (!responseSent && !res.headersSent) {
            responseSent = true;
            res.status(status).json({ code: message });
        }
    }

    async function cleanUpSession() {
        aborted = true;
        if (pairTimeout) {
            clearTimeout(pairTimeout);
            pairTimeout = null;
        }
        if (activeSocket) {
            try { activeSocket.ev.removeAllListeners(); } catch (_) {}
            try { activeSocket.ws?.close(); } catch (_) {}
            try { activeSocket.end(undefined); } catch (_) {}
            activeSocket = null;
        }
        if (!sessionCleanedUp) {
            sessionCleanedUp = true;
            try { await removeFile(path.join(sessionDir, id)); } catch (_) {}
        }
    }

    pairTimeout = setTimeout(async () => {
        if (!responseSent) {
            console.error(`[pair:${id}] Timed out waiting for pairing code`);
            sendErrorResponse(500, "Failed to generate pairing code");
            await cleanUpSession();
        }
    }, 30000);

    const version = await getWaVersion(fetchLatestWaWebVersion, fetchLatestBaileysVersion);

    async function GIFTED_PAIR_CODE() {
        if (aborted) return;

        const { state, saveCreds } = await useMultiFileAuthState(path.join(sessionDir, id));

        let Gifted;
        try {
            const pinoLogger = pino({ level: "fatal" }).child({ level: "fatal" });
            Gifted = giftedConnect({
                ...(version ? { version } : {}),
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, pinoLogger),
                },
                printQRInTerminal: false,
                logger: pinoLogger,
                browser: Browsers.ubuntu("Chrome"),
                syncFullHistory: false,
                generateHighQualityLinkPreview: true,
                shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
                getMessage: async () => undefined,
                markOnlineOnConnect: true,
                defaultQueryTimeoutMs: undefined,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000
            });
            activeSocket = Gifted;
        } catch (err) {
            console.error(`[pair:${id}] giftedConnect failed:`, err.message);
            sendErrorResponse(500, "Service is Currently Unavailable");
            await cleanUpSession();
            return;
        }

        Gifted.ev.on('creds.update', saveCreds);

        Gifted.ev.on("connection.update", async (s) => {
            if (aborted) return;

            const { connection, lastDisconnect, qr } = s;
            const statusCode = lastDisconnect?.error?.output?.statusCode;

            if (qr && !Gifted.authState.creds.registered && !pairingRequested && !responseSent) {
                pairingRequested = true;
                try {
                    await delay(500);
                    if (aborted) return;
                    const code = await Gifted.requestPairingCode(num);
                    console.log(`[pair:${id}] Got code: ${code}`);
                    if (pairTimeout) {
                        clearTimeout(pairTimeout);
                        pairTimeout = null;
                    }
                    if (!responseSent && !res.headersSent) {
                        responseSent = true;
                        res.json({ code: code, fallback: sessionType === 'short' && !isConfigured() });
                    }
                } catch (codeErr) {
                    console.error(`[pair:${id}] requestPairingCode error:`, codeErr?.message || codeErr);
                    sendErrorResponse(500, "Failed to generate pairing code");
                    await cleanUpSession();
                    return;
                }
            }

            if (connection === "open") {
                pairingDone = true;
                if (pairTimeout) {
                    clearTimeout(pairTimeout);
                    pairTimeout = null;
                }
                try {
                    try { await Gifted.groupAcceptInvite(GC_JID); } catch (_) {}

                    await delay(50000);

                    let sessionData = null;
                    let attempts = 0;
                    while (attempts < 15 && !sessionData) {
                        try {
                            const credsPath = path.join(sessionDir, id, "creds.json");
                            if (fs.existsSync(credsPath)) {
                                const data = fs.readFileSync(credsPath);
                                if (data && data.length > 100) { sessionData = data; break; }
                            }
                            await delay(8000);
                        } catch (_) { await delay(2000); }
                        attempts++;
                    }

                    if (!sessionData) { await cleanUpSession(); return; }

                    const compressedData = zlib.gzipSync(sessionData);
                    const b64data = compressedData.toString('base64');
                    const fullSession = SESSION_PREFIX + b64data;

                    let msgText, msgButtons;
                    if (isConfigured() && sessionType === 'short') {
                        const shortId = await saveSession(fullSession);
                        const shortSession = `${SESSION_PREFIX}${shortId}`;
                        msgText = `*SESSION ID ✅*\n\n${shortSession}`;
                        msgButtons = [
                            { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy Session', copy_code: shortSession }) },
                            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Visit Bot Repo', url: BOT_REPO }) },
                            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Join WaChannel', url: WA_CHANNEL }) }
                        ];
                    } else {
                        msgText = `*SESSION ID ✅*\n\n${fullSession}`;
                        msgButtons = [
                            { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy Session', copy_code: fullSession }) },
                            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Visit Bot Repo', url: BOT_REPO }) },
                            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Join WaChannel', url: WA_CHANNEL }) }
                        ];
                    }

                    await delay(5000);
                    let sessionSent = false, sendAttempts = 0;
                    while (sendAttempts < 5 && !sessionSent) {
                        try {
                            await sendButtons(Gifted, Gifted.user.id, {
                                title: '', text: msgText, footer: MSG_FOOTER, buttons: msgButtons
                            });
                            sessionSent = true;
                            console.log(`[pair:${id}] Session sent successfully`);
                        } catch (sendError) {
                            console.error(`[pair:${id}] Send attempt ${sendAttempts + 1} failed:`, sendError.message);
                            sendAttempts++;
                            if (sendAttempts < 5) await delay(3000);
                        }
                    }

                    await delay(3000);
                } catch (sessionError) {
                    console.error(`[pair:${id}] Session processing error:`, sessionError.message);
                } finally {
                    await cleanUpSession();
                }

            } else if (connection === "close") {
                const isFatal =
                    pairingDone ||
                    aborted ||
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === 401 ||
                    statusCode === 403 ||
                    reconnectCount >= MAX_RECONNECTS ||
                    (!responseSent && reconnectCount >= 3);

                if (isFatal) {
                    console.error(`[pair:${id}] Closing permanently (status=${statusCode}, done=${pairingDone}, retries=${reconnectCount})`);
                    sendErrorResponse(500, "Failed to generate pairing code");
                    await cleanUpSession();
                    return;
                }

                if (!responseSent) {
                    pairingRequested = false;
                }

                reconnectCount++;
                const waitMs = statusCode === DisconnectReason.restartRequired || statusCode === 515 ? 1500 : 3000;
                await delay(waitMs);
                if (!aborted) {
                    GIFTED_PAIR_CODE();
                }
            }
        });
    }

    try {
        await GIFTED_PAIR_CODE();
    } catch (finalError) {
        console.error(`[pair:${id}] Final error:`, finalError.message);
        sendErrorResponse(500, "Service Error");
        await cleanUpSession();
    }
});

module.exports = router;
