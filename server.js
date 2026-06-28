require("dotenv").config();
const express = require("express");
const fs = require("fs");
const axios = require("axios");
const P = require("pino");
const qrcode = require("qrcode-terminal");

const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = require("@whiskeysockets/baileys");

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/* ==================================================
GLOBALS
================================================== */

let sock = null;
let isWhatsAppConnected = false;

let jobQueue = [];
let isLoadingJobs = false;

let queueIntervalId = null;
let refreshIntervalId = null;

const TARGET_GROUPS = [
    process.env.GROUP_1,
    process.env.GROUP_2
].filter(Boolean);

const TARGET_CHANNELS = [
    process.env.CHANNEL_1,
    process.env.CHANNEL_2
].filter(Boolean);

const SENT_JOBS_FILE = "sentJobs.json";
let sentJobs = new Set();

/* ==================================================
LOAD SENT JOBS
================================================== */

if (fs.existsSync(SENT_JOBS_FILE)) {
    try {
        const data = JSON.parse(fs.readFileSync(SENT_JOBS_FILE, "utf8"));
        sentJobs = new Set(data);
        console.log(`Loaded ${sentJobs.size} previously sent jobs`);
    } catch (err) {
        console.log("Failed loading sent jobs:", err.message);
    }
}

/* ==================================================
HELPERS
================================================== */

function saveSentJobs() {
    try {
        fs.writeFileSync(
            SENT_JOBS_FILE,
            JSON.stringify([...sentJobs], null, 2)
        );
    } catch (err) {
        console.log("Failed saving sent jobs:", err.message);
    }
}

function formatJobMessage(job) {
    return (
        `🚀 *New DevOps Job*\n\n` +
        `📌 *Title:* ${job.job_title || "N/A"}\n` +
        `📍 *Location:* ${job.location || "N/A"}\n` +
        `💼 *Type:* ${job.job_type || "N/A"}\n` +
        `🧑‍💻 *Experience:* ${job.experience_needed || "N/A"}\n\n` +
        `🔗 *Apply Here*\n${job.job_url || ""}\n\n` +
        `🌐 *For more jobs visit:*\nhttps://careerboat.ai/`
    );
}

/* ==================================================
WHATSAPP SENDER
================================================== */

async function broadcastToGroups(message) {
    if (!sock || !isWhatsAppConnected) {
        console.log("WhatsApp not connected. Skipping send.");
        return false;
    }

    for (const groupId of TARGET_GROUPS) {
        try {
            await sock.sendMessage(groupId, { text: message });
            console.log(`Sent successfully to group ${groupId}`);
            await new Promise(resolve => setTimeout(resolve, 3000));
        } catch (err) {
            console.log(`Failed sending to group ${groupId}: `, err.message);
        }
    }

    for (const channelId of TARGET_CHANNELS) {
        try {
            await sock.sendMessage(channelId, { text: message });
            console.log(`Sent successfully to channel ${channelId}`);
            await new Promise(resolve => setTimeout(resolve, 3000));
        } catch (err) {
            console.log(`Failed sending to channel ${channelId}: `, err.message);
        }
    }

    return true;
}

/* ==================================================
JOB LOADER
================================================== */

async function loadJobs() {
    if (isLoadingJobs) {
        console.log("Job loading already running. Skipping.");
        return;
    }

    isLoadingJobs = true;

    try {
        console.log("Refreshing jobs from API...");
        const queueIds = new Set(jobQueue.map(j => String(j.id)));
        let added = 0;

        for (let page = 1; page <= 36; page++) {
            const response = await axios.get(
                `${process.env.API_URL}&page=${page}`,
                {
                    headers: {
                        Authorization: `Bearer ${process.env.API_TOKEN}`
                    },
                    timeout: 15000
                }
            );

            const jobs = response?.data?.data || [];

            if (jobs.length === 0) {
                break;
            }

            for (const job of jobs) {
                if (!job?.id) {
                    continue;
                }

                const id = String(job.id);

                if (sentJobs.has(id) || queueIds.has(id)) {
                    continue;
                }

                queueIds.add(id);
                jobQueue.push(job);
                added++;
            }

            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        console.log(`Refresh complete. Added ${added} new jobs. Queue size: ${jobQueue.length}`);
    } catch (err) {
        console.log("Job refresh failed:", err.response?.data || err.message);
    } finally {
        isLoadingJobs = false;
    }
}

/* ==================================================
QUEUE PROCESSOR
================================================== */

async function processQueue() {
    try {
        if (!isWhatsAppConnected) {
            console.log("WhatsApp disconnected. Queue paused.");
            return;
        }

        if (jobQueue.length === 0) {
            console.log("Queue empty. Loading fresh jobs...");
            await loadJobs();
            return;
        }

        const job = jobQueue.shift();
        if (!job || !job.id) {
            return;
        }

        const id = String(job.id);
        if (sentJobs.has(id)) {
            console.log(`Skipping duplicate job ${id}`);
            return;
        }

        const message = formatJobMessage(job);
        const sent = await broadcastToGroups(message);

        if (!sent) {
            return;
        }

        sentJobs.add(id);
        saveSentJobs();
        console.log(`Job sent: ${job.job_title}`);
    } catch (err) {
        console.log("Queue processor error:", err.message);
    }
}

/* ==================================================
WHATSAPP CONNECTION
================================================== */

async function startSock() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState("auth_info");
        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            auth: state,
            logger: P({ level: "silent" }),
            browser: ["CareerBoat", "Chrome", "1.0"]
        });

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", async update => {
            const { connection, qr, lastDisconnect } = update;

            if (qr) {
                console.log("\nScan QR Code:\n");
                qrcode.generate(qr, { small: true });
            }

            if (connection === "open") {
                isWhatsAppConnected = true;
                console.log("✅ WHATSAPP CONNECTED");

                await loadJobs();
                await processQueue();

                if (queueIntervalId) clearInterval(queueIntervalId);
                if (refreshIntervalId) clearInterval(refreshIntervalId);

                // Send 1 job every 30 minutes
                queueIntervalId = setInterval(processQueue, 30 * 60 * 1000);

                // Refresh API every 5 minutes
                refreshIntervalId = setInterval(loadJobs, 5 * 60 * 1000);
            }

            if (connection === "close") {
                isWhatsAppConnected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`Connection closed. Status: ${statusCode}`);

                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                if (shouldReconnect) {
                    console.log("Attempting reconnect in 10 seconds...");
                    setTimeout(startSock, 10000);
                } else {
                    console.log("Logged out. Delete auth_info and re-scan QR.");
                }
            }
        });
    } catch (err) {
        console.log("startSock error:", err.message);
        setTimeout(startSock, 10000);
    }
}

/* ==================================================
API ROUTES
================================================== */

app.get("/status", (req, res) => {
    res.json({
        whatsappConnected: isWhatsAppConnected,
        queueLength: jobQueue.length,
        sentJobsCount: sentJobs.size,
        loadingJobs: isLoadingJobs,
        groups: TARGET_GROUPS,
        channels: TARGET_CHANNELS,
        uptimeSeconds: Math.floor(process.uptime())
    });
});

app.get("/my-groups", async (req, res) => {
    try {
        if (!sock || !isWhatsAppConnected) {
            return res.status(400).json({ error: "WhatsApp not connected" });
        }

        const groups = await sock.groupFetchAllParticipating();
        const result = Object.entries(groups).map(([jid, group]) => ({
            jid,
            name: group.subject
        }));

        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/my-channels", async (req, res) => {
    try {
        if (!sock || !isWhatsAppConnected) {
            return res.status(400).json({ error: "WhatsApp not connected" });
        }

        const channels = await sock.newsletterFetchAllParticipating();
        res.json(channels);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/channel-id", async (req, res) => {
    try {
        if (!sock || !isWhatsAppConnected) {
            return res.status(400).json({ error: "WhatsApp not connected" });
        }

        const invite = req.query.invite;
        if (!invite) {
            return res.status(400).json({ error: "Pass ?invite=<invite_code> from the channel's invite link" });
        }

        const data = await sock.newsletterMetadata("invite", invite);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/test", async (req, res) => {
    try {
        await broadcastToGroups("🚀 Test message from CareerBoat Bot");
        res.send("Test message sent");
    } catch (err) {
        res.status(500).send(err.message);
    }
});

app.post("/trigger", async (req, res) => {
    await processQueue();
    res.json({ success: true });
});

/* ==================================================
INITIALIZATION
================================================== */

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

// Save sent jobs backup every 5 mins
setInterval(() => {
    saveSentJobs();
}, 5 * 60 * 1000);

// Start WhatsApp socket connection
startSock();
