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

let sock;
let jobQueue = [];
let isLoadingJobs = false;
let queueIntervalId = null;

const TARGET_GROUPS = [
    process.env.GROUP_1,
    process.env.GROUP_2
].filter(Boolean);

let sentJobs = new Set();

if (fs.existsSync("sentJobs.json")) {
    try {
        sentJobs = new Set(
            JSON.parse(fs.readFileSync("sentJobs.json", "utf8"))
        );
        console.log(`Loaded ${sentJobs.size} sent jobs`);
    } catch (err) {
        console.log("Unable to load sentJobs.json:", err.message);
    }
}

function saveSentJobs() {
    try {
        fs.writeFileSync(
            "sentJobs.json",
            JSON.stringify([...sentJobs], null, 2)
        );
    } catch (err) {
        console.log("Failed to save sentJobs.json:", err.message);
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
        `🤖 CareerBoat Auto Job Bot`
    );
}

async function broadcastToGroups(message) {
    if (!sock) return;

    for (const groupId of TARGET_GROUPS) {
        try {
            await sock.sendMessage(groupId, {
                text: message
            });

            console.log(`Sent to ${groupId}`);

            await new Promise(resolve =>
                setTimeout(resolve, 3000)
            );

        } catch (err) {
            console.log(
                `Failed sending to ${groupId}:`,
                err.message
            );
        }
    }
}

async function loadJobs() {

    if (isLoadingJobs) return;

    isLoadingJobs = true;

    try {

        console.log("Fetching jobs...");

        let tempQueue = [];
        const queueIds = new Set();

        for (let page = 1; page <= 36; page++) {

            console.log(`Loading page ${page}/36`);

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

                if (
                    job &&
                    job.id &&
                    !sentJobs.has(job.id) &&
                    !queueIds.has(job.id)
                ) {
                    queueIds.add(job.id);
                    tempQueue.push(job);
                }
            }

            await new Promise(resolve =>
                setTimeout(resolve, 1000)
            );
        }

        jobQueue = tempQueue;

        console.log(
            `Queue loaded successfully. New jobs: ${jobQueue.length}`
        );

    } catch (err) {

        console.log(
            "loadJobs error:",
            err.response?.data || err.message
        );

    } finally {

        isLoadingJobs = false;
    }
}

async function processQueue() {

    try {

        if (jobQueue.length === 0) {

            console.log(
                "Queue empty. Reloading jobs..."
            );

            await loadJobs();

            return;
        }

        const job = jobQueue.shift();

        const message =
            formatJobMessage(job);

        await broadcastToGroups(message);

        sentJobs.add(job.id);

        saveSentJobs();

        console.log(
            `Sent: ${job.job_title}`
        );

    } catch (err) {

        console.log(
            "Queue processing error:",
            err.message
        );
    }
}

async function startSock() {

    const {
        state,
        saveCreds
    } = await useMultiFileAuthState(
        "auth_info"
    );

    const {
        version
    } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        auth: state,
        logger: P({ level: "silent" }),
        browser: [
            "Windows",
            "Chrome",
            "Latest"
        ]
    });

    sock.ev.on(
        "creds.update",
        saveCreds
    );

    sock.ev.on(
        "connection.update",
        async (update) => {

            const {
                connection,
                qr,
                lastDisconnect
            } = update;

            if (qr) {

                console.log(
                    "\nScan QR Code:\n"
                );

                qrcode.generate(qr, {
                    small: true
                });
            }

            if (connection === "open") {

                console.log(
                    "✅ WHATSAPP CONNECTED"
                );

                await loadJobs();

                // send first job immediately
                await processQueue();

                if (queueIntervalId) {
                    clearInterval(
                        queueIntervalId
                    );
                }

                // 1 job every minute
                queueIntervalId =
                    setInterval(
                        processQueue,
                        60 * 1000
                    );
            }

            if (connection === "close") {

                const statusCode =
                    lastDisconnect?.error?.output?.statusCode;

                const shouldReconnect =
                    statusCode !== DisconnectReason.loggedOut;

                console.log(
                    `Connection closed: ${statusCode}`
                );

                if (queueIntervalId) {

                    clearInterval(
                        queueIntervalId
                    );

                    queueIntervalId = null;
                }

                if (shouldReconnect) {

                    console.log(
                        "Reconnecting..."
                    );

                    startSock();
                }
            }
        }
    );
}

/* -------------------------
   API ROUTES
--------------------------*/

app.get("/status", (req, res) => {

    res.json({
        connected: !!sock,
        queueLength: jobQueue.length,
        sentJobsCount: sentJobs.size,
        groups: TARGET_GROUPS
    });
});

app.get("/my-groups", async (req, res) => {

    try {

        const groups =
            await sock.groupFetchAllParticipating();

        const result =
            Object.entries(groups).map(
                ([jid, group]) => ({
                    jid,
                    name: group.subject
                })
            );

        res.json(result);

    } catch (err) {

        res.status(500).json({
            error: err.message
        });
    }
});

app.get("/test", async (req, res) => {

    try {

        await sock.sendMessage(
            TARGET_GROUPS[0],
            {
                text: "🚀 Test message from Job Bot"
            }
        );

        res.send("Message sent");

    } catch (err) {

        res.send(err.message);
    }
});

app.get("/job-test", async (req, res) => {

    try {

        const message =
            `🚀 *New DevOps Job*\n\n` +
            `📌 *Title:* AWS Cloud DevOps Engineer\n` +
            `📍 *Location:* Telangana, India\n` +
            `💼 *Type:* Full Time\n` +
            `🧑‍💻 *Experience:* 8-10 Years\n\n` +
            `🔗 https://www.linkedin.com/jobs/view/4321400945`;

        await broadcastToGroups(
            message
        );

        res.send("Job sent");

    } catch (err) {

        res.send(err.message);
    }
});

app.post("/trigger", async (req, res) => {

    processQueue();

    res.json({
        success: true,
        message: "Triggered"
    });
});

app.get("/check-api", async (req, res) => {

    try {

        const response =
            await axios.get(
                `${process.env.API_URL}&page=1`,
                {
                    headers: {
                        Authorization:
                            `Bearer ${process.env.API_TOKEN}`
                    }
                }
            );

        res.json(response.data);

    } catch (err) {

        res.status(500).json({
            error: err.message
        });
    }
});

const PORT =
    process.env.PORT || 3000;

app.listen(PORT, () => {

    console.log(
        `Server running on port ${PORT}`
    );
});

setInterval(() => {
    saveSentJobs();
}, 5 * 60 * 1000);

startSock();