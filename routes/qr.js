const { 
    giftedId,
    removeFile
} = require('../gift');
const { SESSION_PREFIX, GC_JID, BOT_REPO, WA_CHANNEL, MSG_FOOTER } = require('../config');
const { isConfigured, saveSession } = require('../gift/sessionStore');
const QRCode = require('qrcode');
const express = require('express');
const zlib = require('zlib');
const path = require('path');
const fs = require('fs');
let router = express.Router();
const pino = require("pino");
const { sendButtons } = require('gifted-btns');
const {
    default: giftedConnect,
    useMultiFileAuthState,
    Browsers,
    delay,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    DisconnectReason
} = require("@whiskeysockets/baileys");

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

async function getWaVersion() {
    try {
        if (typeof fetchLatestWaWebVersion === 'function') {
            const { version } = await fetchLatestWaWebVersion({});
            if (version) return version;
        }
    } catch (_) {}
    try {
        const { version } = await fetchLatestBaileysVersion();
        if (version) return version;
    } catch (_) {}
    return undefined;
}

router.get('/session', async (req, res) => {
    const id = giftedId();
    const sessionType = (req.query.type || 'short').toLowerCase();
    let responseSent = false;
    let sessionCleanedUp = false;
    let pairingDone = false;
    let aborted = false;
    let reconnectCount = 0;
    const MAX_RECONNECTS = 5;
    let activeSocket = null;
    let qrTimeout = null;

    function sendErrorResponse(status, message) {
        if (!responseSent && !res.headersSent) {
            responseSent = true;
            res.status(status).json({ code: message });
        }
    }

    async function cleanUpSession() {
        aborted = true;
        if (qrTimeout) {
            clearTimeout(qrTimeout);
            qrTimeout = null;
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

    // Prevent the HTTP request from hanging forever if QR never arrives
    qrTimeout = setTimeout(async () => {
        if (!responseSent) {
            console.error(`[qr:${id}] Timed out waiting for QR code`);
            sendErrorResponse(500, "QR Service is Currently Unavailable");
            await cleanUpSession();
        }
    }, 30000);

    const version = await getWaVersion();

    async function GIFTED_QR_CODE() {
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
                defaultQueryTimeoutMs: undefined,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000
            });
            activeSocket = Gifted;
        } catch (err) {
            console.error(`[qr:${id}] giftedConnect failed:`, err.message);
            sendErrorResponse(500, "QR Service is Currently Unavailable");
            await cleanUpSession();
            return;
        }

        Gifted.ev.on('creds.update', saveCreds);

        Gifted.ev.on("connection.update", async (s) => {
            if (aborted) return;

            const { connection, lastDisconnect, qr } = s;
            const statusCode = lastDisconnect?.error?.output?.statusCode;

            if (qr && !responseSent) {
                try {
                    const qrImage = await QRCode.toDataURL(qr);
                    if (qrTimeout) {
                        clearTimeout(qrTimeout);
                        qrTimeout = null;
                    }
                    if (!responseSent && !res.headersSent) {
                        responseSent = true;
                        res.send(`
                            <!DOCTYPE html>
                            <html>
                            <head>
                                <title>ATASSA-MD | QR CODE</title>
                                <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
                                <style>
                                    body {
                                        display: flex;
                                        justify-content: center;
                                        align-items: center;
                                        min-height: 100vh;
                                        margin: 0;
                                        background-color: #000;
                                        font-family: Arial, sans-serif;
                                        color: #fff;
                                        text-align: center;
                                        padding: 20px;
                                        box-sizing: border-box;
                                    }
                                    .container {
                                        width: 100%;
                                        max-width: 600px;
                                    }
                                    .qr-container {
                                        position: relative;
                                        margin: 20px auto;
                                        width: 300px;
                                        height: 300px;
                                        display: flex;
                                        justify-content: center;
                                        align-items: center;
                                    }
                                    .qr-code {
                                        width: 300px;
                                        height: 300px;
                                        padding: 10px;
                                        background: white;
                                        border-radius: 20px;
                                        box-shadow: 0 0 0 10px rgba(255,255,255,0.1),
                                                    0 0 0 20px rgba(255,255,255,0.05),
                                                    0 0 30px rgba(255,255,255,0.2);
                                    }
                                    .qr-code img {
                                        width: 100%;
                                        height: 100%;
                                    }
                                    h1 {
                                        color: #fff;
                                        margin: 0 0 15px 0;
                                        font-size: 28px;
                                        font-weight: 800;
                                        text-shadow: 0 0 10px rgba(255,255,255,0.3);
                                    }
                                    p {
                                        color: #ccc;
                                        margin: 20px 0;
                                        font-size: 16px;
                                    }
                                    .back-btn {
                                        display: inline-block;
                                        padding: 12px 25px;
                                        margin-top: 15px;
                                        background: linear-gradient(135deg, #6e48aa 0%, #9d50bb 100%);
                                        color: white;
                                        text-decoration: none;
                                        border-radius: 30px;
                                        font-weight: bold;
                                        border: none;
                                        cursor: pointer;
                                        transition: all 0.3s ease;
                                        box-shadow: 0 4px 15px rgba(0,0,0,0.2);
                                    }
                                    .back-btn:hover {
                                        transform: translateY(-2px);
                                        box-shadow: 0 6px 20px rgba(0,0,0,0.3);
                                    }
                                    .pulse {
                                        animation: pulse 2s infinite;
                                    }
                                    @keyframes pulse {
                                        0% {
                                            box-shadow: 0 0 0 0 rgba(255,255,255,0.4);
                                        }
                                        70% {
                                            box-shadow: 0 0 0 15px rgba(255,255,255,0);
                                        }
                                        100% {
                                            box-shadow: 0 0 0 0 rgba(255,255,255,0);
                                        }
                                    }
                                    @media (max-width: 480px) {
                                        .qr-container {
                                            width: 260px;
                                            height: 260px;
                                        }
                                        .qr-code {
                                            width: 220px;
                                            height: 220px;
                                        }
                                        h1 {
                                            font-size: 24px;
                                        }
                                    }
                                </style>
                            </head>
                            <body>
                                <div class="container">
                                    ${(sessionType === 'short' && !isConfigured()) ? `
                                    <div style="margin-bottom:18px;padding:12px 16px;border-radius:12px;border:1px solid rgba(96,165,250,0.3);background:rgba(30,58,138,0.25);display:flex;align-items:flex-start;gap:10px;text-align:left;">
                                        <span style="font-size:1rem;margin-top:1px;flex-shrink:0;">ℹ️</span>
                                        <p style="margin:0;font-size:0.78rem;color:#93c5fd;line-height:1.5;">Session store is not configured &mdash; automatically switched to <strong>Long session</strong>.</p>
                                    </div>` : ''}
                                    <h1>ATASSA QR CODE</h1>
                                    <div class="qr-container">
                                        <div class="qr-code pulse">
                                            <img src="${qrImage}" alt="QR Code"/>
                                        </div>
                                    </div>
                                    <p>Scan this QR code with your phone to connect</p>
                                    <a href="./" class="back-btn">Back</a>
                                </div>
                                <script>
                                    document.querySelector('.back-btn').addEventListener('mousedown', function(e) {
                                        this.style.transform = 'translateY(1px)';
                                        this.style.boxShadow = '0 2px 10px rgba(0,0,0,0.2)';
                                    });
                                    document.querySelector('.back-btn').addEventListener('mouseup', function(e) {
                                        this.style.transform = 'translateY(-2px)';
                                        this.style.boxShadow = '0 6px 20px rgba(0,0,0,0.3)';
                                    });
                                </script>
                            </body>
                            </html>
                        `);
                    }
                } catch (qrErr) {
                    console.error(`[qr:${id}] QR generation error:`, qrErr.message);
                    sendErrorResponse(500, "Failed to generate QR code");
                    await cleanUpSession();
                    return;
                }
            }

            if (connection === "open") {
                pairingDone = true;
                if (qrTimeout) {
                    clearTimeout(qrTimeout);
                    qrTimeout = null;
                }
                try {
                    try {
                        await Gifted.groupAcceptInvite(GC_JID);
                    } catch (e) {
                        console.log("Group join error:", e.message);
                    }

                    await delay(10000);

                    let sessionData = null;
                    let attempts = 0;
                    const maxAttempts = 10;

                    while (attempts < maxAttempts && !sessionData) {
                        try {
                            const credsPath = path.join(sessionDir, id, "creds.json");
                            if (fs.existsSync(credsPath)) {
                                const data = fs.readFileSync(credsPath);
                                if (data && data.length > 100) {
                                    sessionData = data;
                                    break;
                                }
                            }
                            await delay(2000);
                            attempts++;
                        } catch (readError) {
                            console.error("Read error:", readError);
                            await delay(2000);
                            attempts++;
                        }
                    }

                    if (!sessionData) {
                        await cleanUpSession();
                        return;
                    }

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

                    let sessionSent = false, sendAttempts = 0;
                    while (sendAttempts < 3 && !sessionSent) {
                        try {
                            await sendButtons(Gifted, Gifted.user.id, {
                                title: '',
                                text: msgText,
                                footer: MSG_FOOTER,
                                buttons: msgButtons
                            });
                            sessionSent = true;
                        } catch (sendError) {
                            console.error(`[qr:${id}] Send attempt ${sendAttempts + 1} failed:`, sendError.message);
                            sendAttempts++;
                            if (sendAttempts < 3) await delay(3000);
                        }
                    }

                    await delay(2000);
                } catch (sendError) {
                    console.error(`[qr:${id}] Error sending session:`, sendError);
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
                    statusCode === DisconnectReason.timedOut ||
                    statusCode === 408 ||
                    reconnectCount >= MAX_RECONNECTS ||
                    (!responseSent && reconnectCount >= 3);

                if (isFatal) {
                    console.error(`[qr:${id}] Closing permanently (status=${statusCode}, done=${pairingDone}, retries=${reconnectCount})`);
                    sendErrorResponse(500, "QR Service is Currently Unavailable");
                    await cleanUpSession();
                    return;
                }

                // Reconnect quickly on 515 (restart required after QR scan)
                reconnectCount++;
                const waitMs = statusCode === DisconnectReason.restartRequired || statusCode === 515 ? 1500 : 3000;
                await delay(waitMs);
                if (!aborted) {
                    GIFTED_QR_CODE();
                }
            }
        });
    }

    try {
        await GIFTED_QR_CODE();
    } catch (finalError) {
        console.error(`[qr:${id}] Final error:`, finalError);
        sendErrorResponse(500, "Service Error");
        await cleanUpSession();
    }
});

module.exports = router;
