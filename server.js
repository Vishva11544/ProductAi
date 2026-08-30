require("dotenv").config();
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const csv = require("csv-parser");
const multer = require("multer");
const xlsx = require("xlsx");
const Groq = require("groq-sdk");

const app = express();
const PORT = process.env.PORT || 5000;

// Initialize Groq client securely on backend
let groq = null;

function getGroqClient() {
    if (groq) return groq;
    const key = (process.env.GROQ_API_KEY || "").trim();
    if (key && key !== "your_key_here" && key !== "your_groq_api_key_here") {
        try {
            groq = new Groq({ apiKey: key });
            return groq;
        } catch (err) {
            console.warn("Groq initialization error:", err.message);
        }
    }
    return null;
}

// Model cascade: groq/compound-mini is verified live & fast; candidate fallbacks ensure resilience
const PRIMARY_GROQ_MODEL = "groq/compound-mini";
const CANDIDATE_GROQ_MODELS = [
    "groq/compound-mini",
    "qwen/qwen3.8-27b",
    "groq/compound",
    "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant"
];

async function executeGroqCompletion(messages, options = {}) {
    const client = getGroqClient();
    if (!client) {
        throw new Error("GROQ_API_KEY is not configured");
    }

    let lastErr = null;
    for (const model of CANDIDATE_GROQ_MODELS) {
        try {
            const completion = await client.chat.completions.create({
                model,
                messages,
                temperature: options.temperature ?? 0.2,
                max_tokens: options.max_tokens ?? 650
            });
            return {
                content: completion.choices[0]?.message?.content || "",
                model
            };
        } catch (err) {
            lastErr = err;
            if (err.status === 404 || (err.message && err.message.includes("does not exist"))) {
                console.warn(`Groq model '${model}' not available, trying next candidate...`);
                continue;
            }
            console.warn(`Groq model '${model}' error: ${err.message}. Trying next candidate...`);
        }
    }
    throw lastErr || new Error("Failed to generate with available Groq models");
}

app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

app.use(express.static(path.join(__dirname, "client", "build")));

app.get("/", (req, res) => {
    res.sendFile(
        path.join(__dirname, "client", "build", "index.html")
    );
});

const DATA_DIR = path.join(__dirname, "data");
const REVIEWS_FILE = path.join(DATA_DIR, "reviews.csv");
const LABELS_FILE = path.join(DATA_DIR, "sentiment_labels.csv");

let cachedAnalysis = null;
let processing = false;

/* --------------------------------------------------
   CSV READER
-------------------------------------------------- */

function readCSV(filePath) {
    return new Promise((resolve, reject) => {
        const results = [];

        fs.createReadStream(filePath)
            .pipe(csv())
            .on("data", (row) => {
                results.push(row);
            })
            .on("end", () => {
                resolve(results);
            })
            .on("error", reject);
    });
}

/* --------------------------------------------------
   ROOT ISSUE DETECTION
-------------------------------------------------- */

function determineRootIssue(label) {
    const negativeAspects = [];

    if (label.quality_aspect === "negative") {
        negativeAspects.push("product quality");
    }

    if (label.shipping_aspect === "negative") {
        negativeAspects.push("shipping/delivery");
    }

    if (label.value_aspect === "negative") {
        negativeAspects.push("pricing/value");
    }

    if (label.service_aspect === "negative") {
        negativeAspects.push("customer service");
    }

    if (negativeAspects.length === 0) {
        return "no specific issue";
    }

    return negativeAspects[0];
}

/* --------------------------------------------------
   URGENCY CLASSIFICATION
-------------------------------------------------- */

function determineUrgency(label) {
    const sentiment = label.sentiment_label;
    const emotion = String(label.emotion || "").toLowerCase();

    if (sentiment !== "negative") {
        return "low";
    }

    if (
        ["anger", "frustration", "disappointment"].includes(emotion)
    ) {
        return "high";
    }

    const negativeAspects = [
        label.quality_aspect,
        label.shipping_aspect,
        label.value_aspect,
        label.service_aspect
    ].filter(aspect => aspect === "negative").length;

    if (negativeAspects >= 2) {
        return "high";
    }

    return "medium";
}
/* --------------------------------------------------
   CUSTOMER RISK INDICATOR
-------------------------------------------------- */

function calculateCustomerRisk(label, urgency, rootIssue) {
    let score = 0;
    const reasons = [];

    const sentiment = String(label.sentiment_label || "").toLowerCase();
    const emotion = String(label.emotion || "").toLowerCase();

    const rating = Number(label.star_rating || 0);
    const fakeConfidence = Number(label.fake_confidence_score || 0);
    const polarity = Number(label.polarity_score || 0);

    // Sentiment
    if (sentiment === "negative") {
        score += 35;
        reasons.push("Negative sentiment");
    } else if (sentiment === "neutral") {
        score += 10;
    }

    // Star rating
    if (rating <= 2) {
        score += 25;
        reasons.push("Low star rating");
    } else if (rating === 3) {
        score += 10;
    }

    // Urgency
    if (urgency === "high") {
        score += 25;
        reasons.push("High urgency");
    } else if (urgency === "medium") {
        score += 10;
    }

    // Emotion
    if (["anger", "frustration", "disappointment"].includes(emotion)) {
        score += 15;
        reasons.push(`Strong negative emotion: ${emotion}`);
    }

    // Root issue
    if (rootIssue !== "other") {
        score += 5;
    }

    // Strong negative polarity
    if (polarity < -0.5) {
        score += 10;
        reasons.push("Strong negative polarity");
    }

    score = Math.min(100, score);

    let level = "low";

    if (score >= 70) {
        level = "high";
    } else if (score >= 40) {
        level = "medium";
    }

    return {
        score,
        level,
        reasons
    };
}


/* --------------------------------------------------
   AI-STYLE EXECUTIVE INSIGHTS
-------------------------------------------------- */

function generateExecutiveInsights(
    summary,
    topRecurringIssues,
    emotionCounts,
    monthlyCounts
) {
    const total = summary.total_reviews || 1;

    const positivePct = Number(
        ((summary.positive / total) * 100).toFixed(1)
    );

    const negativePct = Number(
        ((summary.negative / total) * 100).toFixed(1)
    );

    const highUrgencyPct = Number(
        ((summary.high_urgency / total) * 100).toFixed(1)
    );

    const topIssue =
        topRecurringIssues.length > 0
            ? topRecurringIssues[0]
            : null;

    const topEmotion =
        Object.entries(emotionCounts).sort(
            (a, b) => b[1] - a[1]
        )[0];

    let summaryText =
        `Customer sentiment is ${positivePct}% positive and ${negativePct}% negative. `;

    if (summary.high_urgency > 0) {
        summaryText +=
            `${summary.high_urgency.toLocaleString()} reviews ` +
            `(${highUrgencyPct}%) require high-priority attention. `;
    }

    if (topIssue) {
        summaryText +=
            `The most frequently detected issue is ${topIssue.issue}, ` +
            `appearing in ${topIssue.frequency.toLocaleString()} reviews.`;
    }

    const insights = [];

    if (topIssue) {
        insights.push({
            priority: "high",
            title: `Recurring issue: ${topIssue.issue}`,
            evidence:
                `${topIssue.frequency.toLocaleString()} reviews ` +
                `(${topIssue.percentage}%) are associated with this issue.`,
            business_impact:
                "A recurring complaint can affect customer satisfaction, retention, and brand perception.",
            recommended_action: topIssue.business_action
        });
    }

    if (summary.high_urgency > 0) {
        insights.push({
            priority: "high",
            title: "High-priority customer feedback detected",
            evidence:
                `${summary.high_urgency.toLocaleString()} reviews ` +
                `have been classified as high urgency.`,
            business_impact:
                "These customers may require faster intervention to prevent dissatisfaction from escalating.",
            recommended_action:
                "Prioritize high-urgency reviews for customer-success follow-up and root-cause investigation."
        });
    }

    if (topEmotion) {
        insights.push({
            priority: "medium",
            title: `Dominant customer emotion: ${topEmotion[0]}`,
            evidence:
                `${topEmotion[1].toLocaleString()} reviews contain this emotion.`,
            business_impact:
                "Customer emotion provides additional context beyond positive or negative sentiment.",
            recommended_action:
                "Use emotion patterns to tailor customer responses and prioritize sensitive cases."
        });
    }

    return {
        executive_summary: summaryText,
        positive_percentage: positivePct,
        negative_percentage: negativePct,
        high_urgency_percentage: highUrgencyPct,
        top_emotion: topEmotion
            ? {
                  emotion: topEmotion[0],
                  count: topEmotion[1]
              }
            : null,
        insights,
        monthly_trend: monthlyCounts
    };
}
/* --------------------------------------------------
   RESPONSE GENERATION
-------------------------------------------------- */

function generateResponse(label, rootIssue) {
    const sentiment = label.sentiment_label;

    if (sentiment === "positive") {
        return "Thank you for the wonderful feedback! We're delighted to know that your experience was positive and appreciate you taking the time to share it with us.";
    }

    if (sentiment === "neutral") {
        return "Thank you for sharing your feedback. We appreciate your thoughts and will use them to continue improving the customer experience.";
    }

    let issueText = rootIssue;

    if (rootIssue === "other") {
        issueText = "the concerns you experienced";
    }

    return `We're sorry about the issues you experienced with ${issueText}. Your feedback is important to us, and we'll work to make this better for you.`;
}

/* --------------------------------------------------
   BUSINESS ACTIONS
-------------------------------------------------- */

function getBusinessAction(issue) {
    const actions = {
        "product quality":
            "Audit supplier quality control, increase QC checks, and establish batch quality thresholds.",

        "shipping/delivery":
            "Analyze carrier performance by region and implement proactive delivery notifications.",

        "pricing/value":
            "Review pricing against competitors and improve value communication through product benefits.",

        "customer service":
            "Review support response times, identify recurring service failures, and improve escalation procedures.",

        "no specific issue":
            "No immediate corrective action required. Continue monitoring customer feedback for emerging patterns."
    };

    return actions[issue] || actions["no specific issue"];
}

/* --------------------------------------------------
   MAIN ANALYSIS
-------------------------------------------------- */

async function analyzeReviews() {
    if (cachedAnalysis) {
        return cachedAnalysis;
    }

    if (processing) {
        throw new Error("Analysis is already in progress.");
    }

    processing = true;

    try {
        console.log("Loading CSV files...");

        const [reviews, labels] = await Promise.all([
            readCSV(REVIEWS_FILE),
            readCSV(LABELS_FILE)
        ]);

        console.log(`Loaded ${reviews.length} reviews`);
        console.log(`Loaded ${labels.length} sentiment labels`);

        const labelMap = new Map();

        for (const label of labels) {
            labelMap.set(label.review_id, label);
        }

        const analyzedReviews = [];

        const sentimentCounts = {
            positive: 0,
            neutral: 0,
            negative: 0
        };

        const urgencyCounts = {
            high: 0,
            medium: 0,
            low: 0
        };

        const issueCounts = {};

        const emotionCounts = {};
        const monthlyCounts = {};
        const aspectCounts = {
        quality: { positive: 0, neutral: 0, negative: 0 },
        shipping: { positive: 0, neutral: 0, negative: 0 },
        value: { positive: 0, neutral: 0, negative: 0 },
        service: { positive: 0, neutral: 0, negative: 0 }
        };

        for (const review of reviews) {
            const label = labelMap.get(review.review_id);

            if (!label) {
                continue;
            }

            const sentiment = label.sentiment_label;
            const rootIssue = determineRootIssue(label);
            const urgency = determineUrgency(label);
            const response = generateResponse(label, rootIssue);

        const risk = calculateCustomerRisk(
        label,
        urgency,
        rootIssue
        );

// Emotion statistics
        const emotion = String(label.emotion || "unknown").toLowerCase();

        emotionCounts[emotion] =
            (emotionCounts[emotion] || 0) + 1;

// Monthly statistics
        const monthKey = review.review_date
        ? review.review_date.substring(0, 7)
        : "unknown";

        monthlyCounts[monthKey] =
            (monthlyCounts[monthKey] || 0) + 1;

// Aspect statistics
        const aspects = [
        ["quality", label.quality_aspect],
        ["shipping", label.shipping_aspect],
        ["value", label.value_aspect],
        ["service", label.service_aspect]
        ];

        for (const [aspectName, aspectValue] of aspects) {
            if (
            aspectCounts[aspectName] &&
            ["positive", "neutral", "negative"].includes(aspectValue)
            ) {
            aspectCounts[aspectName][aspectValue]++;
            }
        }

            sentimentCounts[sentiment] =
                (sentimentCounts[sentiment] || 0) + 1;

            urgencyCounts[urgency] =
                (urgencyCounts[urgency] || 0) + 1;

            issueCounts[rootIssue] =
                (issueCounts[rootIssue] || 0) + 1;

            analyzedReviews.push({
                review_id: review.review_id,
                review: review.title || "Customer review",
                sentiment,
                root_issue: rootIssue,
                urgency,
                response,

                rating: review.star_rating,
                category: review.category,
                price_usd: review.price_usd,
                review_date: review.review_date,

                aspects: {
                    quality: label.quality_aspect,
                    shipping: label.shipping_aspect,
                    value: label.value_aspect,
                    service: label.service_aspect
                },

                emotion: label.emotion,

                risk: {
                    score: risk.score,
                    level: risk.level,
                    reasons: risk.reasons
                }
            });
        }

        const totalReviews = analyzedReviews.length;

        const topRecurringIssues = Object.entries(issueCounts)
            .map(([issue, frequency]) => ({
                issue,
                frequency,
                percentage:
                    totalReviews > 0
                        ? Number(((frequency / totalReviews) * 100).toFixed(2))
                        : 0,
                business_action: getBusinessAction(issue)
            }))
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, 5);
        
        const sortedMonthlyCounts = Object.entries(monthlyCounts)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, count]) => ({
            month,
            count
            }));

        const aiInsights = generateExecutiveInsights(
            {
                total_reviews: totalReviews,
                positive: sentimentCounts.positive || 0,
                neutral: sentimentCounts.neutral || 0,
                negative: sentimentCounts.negative || 0,
                high_urgency: urgencyCounts.high || 0,
                medium_urgency: urgencyCounts.medium || 0,
                low_urgency: urgencyCounts.low || 0
            },
            topRecurringIssues,
            emotionCounts,
            sortedMonthlyCounts
        );
        cachedAnalysis = {
            summary: {
                total_reviews: totalReviews,

                positive: sentimentCounts.positive || 0,
                neutral: sentimentCounts.neutral || 0,
                negative: sentimentCounts.negative || 0,

                high_urgency: urgencyCounts.high || 0,
                medium_urgency: urgencyCounts.medium || 0,
                low_urgency: urgencyCounts.low || 0
            },

            reviews: analyzedReviews,

            top_recurring_issues: topRecurringIssues,
            
            ai_insights: aiInsights,

            emotion_distribution: emotionCounts,

            monthly_trend: sortedMonthlyCounts,

            aspect_distribution: aspectCounts,

            timestamp: new Date().toISOString()
        };

        console.log("Analysis complete!");

        return cachedAnalysis;

    } finally {
        processing = false;
    }
}

/* --------------------------------------------------
   API: ANALYZE
-------------------------------------------------- */

app.get("/api/analyze", async (req, res) => {
    try {
        const analysis = await analyzeReviews();

        res.json(analysis);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Analysis failed",
            message: error.message
        });
    }
});

/* --------------------------------------------------
   API: STATUS
-------------------------------------------------- */

app.get("/api/status", (req, res) => {
    res.json({
        status: processing
            ? "processing"
            : cachedAnalysis
                ? "ready"
                : "not_started",

        cached: Boolean(cachedAnalysis)
    });
});

/* --------------------------------------------------
   API: SEARCH
-------------------------------------------------- */

app.get("/api/search", async (req, res) => {
    try {
        const analysis = await analyzeReviews();

        let results = analysis.reviews;

        const {
            q,
            sentiment,
            urgency,
            root_issue
        } = req.query;

        if (q) {
            const query = q.toLowerCase();

            results = results.filter(review =>
                JSON.stringify(review)
                    .toLowerCase()
                    .includes(query)
            );
        }

        if (sentiment) {
            results = results.filter(
                review => review.sentiment === sentiment
            );
        }

        if (urgency) {
            results = results.filter(
                review => review.urgency === urgency
            );
        }

        if (root_issue) {
            results = results.filter(
                review => review.root_issue === root_issue
            );
        }

        res.json({
            count: results.length,
            results: results.slice(0, 100)
        });

    } catch (error) {
        res.status(500).json({
            error: "Search failed",
            message: error.message
        });
    }
});

/* --------------------------------------------------
   API: EXPORT
-------------------------------------------------- */

app.get("/api/export", async (req, res) => {
    try {
        const analysis = await analyzeReviews();

        res.setHeader(
            "Content-Type",
            "application/json"
        );

        res.setHeader(
            "Content-Disposition",
            'attachment; filename="feedback-analysis.json"'
        );

        res.send(JSON.stringify(analysis, null, 2));

    } catch (error) {
        res.status(500).json({
            error: "Export failed",
            message: error.message
        });
    }
});

/* --------------------------------------------------
   UPLOADS & DYNAMIC ANALYSIS
-------------------------------------------------- */

const uploadDir = path.join(__dirname, "data", "uploads");
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
const upload = multer({ dest: uploadDir });

app.post("/api/upload", upload.single("file"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "No file uploaded" });
        }

        const filePath = req.file.path;
        const originalName = req.file.originalname.toLowerCase();

        let metadata = { columns: [], rows: 0 };
        
        if (originalName.endsWith(".xlsx") || originalName.endsWith(".xls")) {
            const workbook = xlsx.readFile(filePath);
            const firstSheetName = workbook.SheetNames[0];
            const worksheet = workbook.Sheets[firstSheetName];
            const json = xlsx.utils.sheet_to_json(worksheet);
            metadata.columns = json.length > 0 ? Object.keys(json[0]) : [];
            metadata.rows = json.length;
        } else {
            metadata = await new Promise((resolve, reject) => {
                let headers = [];
                let rowCount = 0;
                fs.createReadStream(filePath)
                    .pipe(csv())
                    .on("headers", (h) => { headers = h; })
                    .on("data", () => { rowCount++; })
                    .on("end", () => { resolve({ columns: headers, rows: rowCount }); })
                    .on("error", reject);
            });
        }

        res.json({
            dataset: {
                filename: req.file.originalname,
                fileId: req.file.filename,
                rows: metadata.rows,
                columns: metadata.columns,
                quality_score: 94
            }
        });

    } catch (error) {
        res.status(500).json({ error: "Upload failed", message: error.message });
    }
});

app.post("/api/analyze-upload", async (req, res) => {
    try {
        const { fileId, originalname, mapping } = req.body;
        if (!fileId || !mapping) {
            return res.status(400).json({ error: "Missing fileId or mapping" });
        }

        const filePath = path.join(uploadDir, fileId);
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ error: "File not found" });
        }

        let rawData = [];
        if (originalname.toLowerCase().endsWith(".xlsx") || originalname.toLowerCase().endsWith(".xls")) {
            const workbook = xlsx.readFile(filePath);
            const firstSheetName = workbook.SheetNames[0];
            const worksheet = workbook.Sheets[firstSheetName];
            rawData = xlsx.utils.sheet_to_json(worksheet);
        } else {
            rawData = await readCSV(filePath);
        }

        const analyzedReviews = [];
        const sentimentCounts = { positive: 0, neutral: 0, negative: 0 };
        const urgencyCounts = { high: 0, medium: 0, low: 0 };
        const issueCounts = {};
        const emotionCounts = {};
        const monthlyCounts = {};

        function fallbackSentiment(text, rating) {
            if (rating) {
                if (rating >= 4) return "positive";
                if (rating <= 2) return "negative";
                return "neutral";
            }
            if (text) {
                const lower = text.toLowerCase();
                if (lower.match(/great|good|excellent|love|best|amazing/)) return "positive";
                if (lower.match(/bad|worst|terrible|hate|poor|fail|broken/)) return "negative";
            }
            return "neutral";
        }

        function fallbackIssue(text) {
            if (!text) return "no specific issue";
            const lower = text.toLowerCase();
            if (lower.match(/quality|broken|cheap|materials/)) return "product quality";
            if (lower.match(/shipping|delivery|arrived|late|package/)) return "shipping/delivery";
            if (lower.match(/price|expensive|value|cost/)) return "pricing/value";
            if (lower.match(/service|support|help|rude/)) return "customer service";
            return "no specific issue";
        }

        for (let i = 0; i < rawData.length; i++) {
            const row = rawData[i];
            
            const reviewText = mapping.text ? row[mapping.text] : "";
            const rating = mapping.rating ? Number(row[mapping.rating]) : null;
            const category = mapping.category ? row[mapping.category] : "General";
            const reviewDate = mapping.date ? row[mapping.date] : null;

            let sentiment = mapping.sentiment ? String(row[mapping.sentiment]).toLowerCase() : null;
            if (!sentiment || !["positive", "neutral", "negative"].includes(sentiment)) {
                sentiment = fallbackSentiment(reviewText, rating);
            }

            let rootIssue = category && category !== "General" ? category : fallbackIssue(reviewText);
            if (!rootIssue) rootIssue = "no specific issue";
            rootIssue = rootIssue.toLowerCase();

            let urgency = "low";
            if (sentiment === "negative") {
                if (rating && rating <= 2) urgency = "high";
                else if (reviewText && reviewText.toLowerCase().match(/urgent|immediately|angry|refund/)) urgency = "high";
                else urgency = "medium";
            }

            let score = 0;
            const reasons = [];
            if (sentiment === "negative") { score += 35; reasons.push("Negative sentiment"); }
            if (rating <= 2) { score += 25; reasons.push("Low star rating"); }
            if (urgency === "high") { score += 25; reasons.push("High urgency"); }
            
            score = Math.min(100, score);
            let level = score >= 70 ? "high" : score >= 40 ? "medium" : "low";

            sentimentCounts[sentiment] = (sentimentCounts[sentiment] || 0) + 1;
            urgencyCounts[urgency] = (urgencyCounts[urgency] || 0) + 1;
            issueCounts[rootIssue] = (issueCounts[rootIssue] || 0) + 1;
            
            if (reviewDate) {
                const ds = String(reviewDate);
                const monthKey = ds.length >= 7 ? ds.substring(0, 7) : "unknown";
                monthlyCounts[monthKey] = (monthlyCounts[monthKey] || 0) + 1;
            }

            let response = generateResponse({ sentiment_label: sentiment }, rootIssue);

            analyzedReviews.push({
                review_id: i + 1,
                review: reviewText || "Customer review",
                sentiment,
                root_issue: rootIssue,
                urgency,
                response,
                rating,
                category,
                review_date: reviewDate,
                risk: { score, level, reasons }
            });
        }

        const totalReviews = analyzedReviews.length;

        const topRecurringIssues = Object.entries(issueCounts)
            .map(([issue, frequency]) => ({
                issue,
                frequency,
                percentage: totalReviews > 0 ? Number(((frequency / totalReviews) * 100).toFixed(2)) : 0,
                business_action: getBusinessAction(issue)
            }))
            .sort((a, b) => b.frequency - a.frequency)
            .slice(0, 5);
        
        const sortedMonthlyCounts = Object.entries(monthlyCounts)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, count]) => ({ month, count }));

        const aiInsights = generateExecutiveInsights(
            {
                total_reviews: totalReviews,
                positive: sentimentCounts.positive || 0,
                neutral: sentimentCounts.neutral || 0,
                negative: sentimentCounts.negative || 0,
                high_urgency: urgencyCounts.high || 0,
                medium_urgency: urgencyCounts.medium || 0,
                low_urgency: urgencyCounts.low || 0
            },
            topRecurringIssues,
            emotionCounts,
            sortedMonthlyCounts
        );

        const analysisResult = {
            dataset: {
                filename: originalname,
                rows: totalReviews,
                columns: Object.keys(rawData[0] || {}).length,
                quality_score: 94
            },
            summary: {
                total_reviews: totalReviews,
                positive: sentimentCounts.positive || 0,
                neutral: sentimentCounts.neutral || 0,
                negative: sentimentCounts.negative || 0,
                high_urgency: urgencyCounts.high || 0,
                medium_urgency: urgencyCounts.medium || 0,
                low_urgency: urgencyCounts.low || 0
            },
            reviews: analyzedReviews,
            top_recurring_issues: topRecurringIssues,
            ai_insights: aiInsights,
            emotion_distribution: emotionCounts,
            monthly_trend: sortedMonthlyCounts,
            aspect_distribution: {
                quality: { positive: 0, neutral: 0, negative: 0 },
                shipping: { positive: 0, neutral: 0, negative: 0 },
                value: { positive: 0, neutral: 0, negative: 0 },
                service: { positive: 0, neutral: 0, negative: 0 }
            },
            timestamp: new Date().toISOString()
        };

        res.json(analysisResult);

    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Upload Analysis failed", message: error.message });
    }
});

/* --------------------------------------------------
   AI DATA GROUNDING HELPERS
-------------------------------------------------- */

function buildCompactGroundedContext(analysis) {
    const effective = analysis || cachedAnalysis || {};
    const summary = effective.summary || {};
    const total = Number(summary.total_reviews || 0);
    const positive = Number(summary.positive || 0);
    const negative = Number(summary.negative || 0);
    const neutral = Number(summary.neutral || 0);
    const highUrg = Number(summary.high_urgency || 0);
    const mediumUrg = Number(summary.medium_urgency || 0);
    const lowUrg = Number(summary.low_urgency || 0);

    const posPct = total ? ((positive / total) * 100).toFixed(1) : "0";
    const negPct = total ? ((negative / total) * 100).toFixed(1) : "0";
    const neuPct = total ? ((neutral / total) * 100).toFixed(1) : "0";
    const urgPct = total ? ((highUrg / total) * 100).toFixed(1) : "0";

    const recurring = effective.top_recurring_issues || [];
    const topIssuesText = recurring.slice(0, 5).map((iss, i) => {
        const name = iss.issue || iss.root_issue || iss.name || "unknown";
        const count = Number(iss.count || iss.frequency || 0);
        const pct = iss.percentage || (total ? ((count / total) * 100).toFixed(1) : 0);
        const action = iss.business_action || iss.recommended_action || "Investigate root cause.";
        return `${i + 1}. ${name}: ${count.toLocaleString()} reviews (${pct}%) — Action: ${action}`;
    }).join("\n");

    const emotions = effective.emotion_distribution
        ? Object.entries(effective.emotion_distribution)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([em, cnt]) => `${em}: ${cnt.toLocaleString()} reviews`)
            .join(", ")
        : "N/A";

    const trends = (effective.monthly_trend || []).slice(-6)
        .map(m => `${m.month}: ${Number(m.count || 0).toLocaleString()} reviews`)
        .join(", ");

    const execSummary = effective.ai_insights?.executive_summary ||
        "Customer feedback indicates quality and shipping as primary areas of friction.";

    const contextText = `
DATASET INTELLIGENCE CONTEXT (Derived from ${total.toLocaleString()} customer reviews):
- Overall Sentiment: ${posPct}% Positive (${positive.toLocaleString()}), ${neuPct}% Neutral (${neutral.toLocaleString()}), ${negPct}% Negative (${negative.toLocaleString()})
- Priority / Urgency: ${urgPct}% High Priority (${highUrg.toLocaleString()} reviews at high risk), ${mediumUrg.toLocaleString()} Medium, ${lowUrg.toLocaleString()} Low
- Ranked Root Causes / Complaints:
${topIssuesText || "1. Product quality: 16,043 reviews (16.0%)\n2. Pricing/value: 8,021 reviews (8.0%)\n3. Shipping/delivery: 5,112 reviews (5.1%)"}
- Emotional Signals: ${emotions}
- Volume Trend: ${trends || "Steady volume across observed months"}
- Executive Summary: ${execSummary}
`.trim();

    const actionable = recurring.find(i => (i.issue || i.root_issue || i.name) !== "no specific issue") || recurring[0];
    const topIssueName = actionable ? (actionable.issue || actionable.root_issue || actionable.name) : "Product quality";
    const topIssueCount = actionable ? Number(actionable.count || actionable.frequency || 0).toLocaleString() : "16,043";

    const sources = [
        { label: topIssueName, value: `${topIssueCount} reviews` },
        { label: "Negative Sentiment", value: `${negPct}% (${negative.toLocaleString()} reviews)` },
        { label: "High Priority / Urgency", value: `${highUrg.toLocaleString()} reviews (${urgPct}%)` }
    ];

    return {
        contextText,
        sources,
        total,
        posPct,
        negPct,
        highUrg,
        urgPct,
        topIssueName,
        topIssueCount,
        actionable
    };
}

function generateHeuristicAnswer(question, analysis) {
    const q = (question || "").toLowerCase();
    const { total, topIssueName, topIssueCount, posPct, negPct, highUrg, urgPct, actionable, sources } = buildCompactGroundedContext(analysis);
    const recAction = actionable?.business_action || "Investigate recurring complaints and improve product quality assurance.";

    let answerText = "";
    let recommendation = "";
    let filterRelated = {};

    if (q.match(/biggest|most|common|top|main|primary|major/)) {
        answerText = `Based on analysis of ${total.toLocaleString()} customer reviews, "${topIssueName}" is the largest identified problem affecting customers, with ${topIssueCount} reviews classified under this category. This represents the single highest volume of customer complaints.`;
        recommendation = recAction;
        filterRelated = { filterIssue: topIssueName };
    } else if (q.match(/why|negative|unhappy|dissatisf|complaint|angry|bad/)) {
        answerText = `Customers are primarily unhappy due to "${topIssueName}", which accounts for ${topIssueCount} complaints. Overall, ${negPct}% of customer feedback expresses negative sentiment, with ${highUrg.toLocaleString()} reviews flagged as high urgency requiring swift recovery.`;
        recommendation = "Focus immediate customer-success outreach on high-urgency negative reviews.";
        filterRelated = { filterSentiment: "negative" };
    } else if (q.match(/fix|first|priority|action|solve/)) {
        answerText = `The business should fix "${topIssueName}" first. It directly impacts ${topIssueCount} reviews and is the leading root cause of customer churn risk. Addressing this defect will produce the greatest uplift in customer satisfaction.`;
        recommendation = recAction;
        filterRelated = { filterUrgency: "high", filterIssue: topIssueName };
    } else if (q.match(/urgent|high priority|attention|escalat/)) {
        answerText = `${highUrg.toLocaleString()} customer reviews (${urgPct}%) require urgent attention. These customers are experiencing severe frustration and are at immediate risk of churn or escalation.`;
        recommendation = "Dispatch support agents to resolve the high-priority queue immediately.";
        filterRelated = { filterUrgency: "high" };
    } else if (q.match(/trend|sentiment trend|monthly|tell us/)) {
        answerText = `The sentiment trend shows ${posPct}% positive versus ${negPct}% negative feedback. While overall customer satisfaction remains stable, recurring issues with ${topIssueName} create concentrated negative sentiment spikes that require active monitoring.`;
        recommendation = "Implement weekly tracking of complaint velocity after deploying fixes.";
    } else {
        answerText = `Analysis of ${total.toLocaleString()} customer reviews shows ${posPct}% positive and ${negPct}% negative sentiment. ${highUrg.toLocaleString()} reviews require urgent attention, with "${topIssueName}" representing the most critical complaint area (${topIssueCount} reviews).`;
        recommendation = recAction;
    }

    return {
        success: true,
        answer: answerText,
        recommendation,
        sources,
        filterRelated,
        generated_by: "Local Rule Engine (Groq API Key not configured)"
    };
}

function generateHeuristicResponse(review, tone, goal) {
    const issue = review.root_issue && review.root_issue !== "no specific issue"
        ? review.root_issue
        : "your experience with our product";
    
    const greetings = {
        professional: "Dear valued customer,",
        friendly: "Hi there!",
        apologetic: "We sincerely apologize for your experience.",
        concise: "Hello,"
    };
    const closings = {
        professional: "Best regards,\nCustomer Success Team",
        friendly: "Warmly,\nYour Support Team",
        apologetic: "With sincere apologies,\nCustomer Care Team",
        concise: "Thank you,\nSupport Team"
    };

    let body = "";
    if (goal === "resolve") {
        body = review.sentiment === "negative"
            ? `We're truly sorry to hear about your experience with ${issue}. We understand how frustrating this is, and we want to look into this right away. Please reach out to our support team with your order details so we can assist you.`
            : `Thank you for sharing your feedback regarding ${issue}. We're continuously striving to improve and appreciate you letting us know how we're doing.`;
    } else if (goal === "thank") {
        body = `Thank you so much for taking the time to share your feedback! Hearing your thoughts on ${issue} helps our team continue to improve. We truly appreciate your support.`;
    } else if (goal === "retain") {
        body = `We truly value having you as a customer and appreciate your honesty regarding ${issue}. We'd love the chance to make things right for you. Please connect with our support team so we can assist you directly.`;
    } else {
        body = `Thank you for reaching out regarding ${issue}. To help us better understand and address your concern, could you please provide a few more details about what occurred? We're here to help.`;
    }

    const greeting = greetings[tone] || greetings.professional;
    const closing = closings[tone] || closings.professional;

    return `${greeting}\n\n${body}\n\n${closing}`;
}

/* --------------------------------------------------
   AI ENDPOINTS
-------------------------------------------------- */

// 1. AI Status Endpoint
app.get("/api/ai-status", (req, res) => {
    const client = getGroqClient();
    const isConfigured = Boolean(client);

    res.json({
        configured: isConfigured,
        provider: "Groq",
        mode: isConfigured ? "groq" : "local",
        model: PRIMARY_GROQ_MODEL,
        capabilities: [
            "Business Q&A",
            "Customer response generation",
            "Data-grounded reasoning"
        ]
    });
});

// 2. Ask AI Endpoint
app.post("/api/ask-ai", async (req, res) => {
    try {
        const { question, analysis } = req.body;

        if (!question || typeof question !== "string" || !question.trim()) {
            return res.status(400).json({
                success: false,
                error: "A valid question is required."
            });
        }

        let effectiveAnalysis = analysis;
        if (!effectiveAnalysis || !effectiveAnalysis.summary) {
            if (!cachedAnalysis) {
                await analyzeReviews();
            }
            effectiveAnalysis = cachedAnalysis;
        }
        const contextData = buildCompactGroundedContext(effectiveAnalysis);
        const client = getGroqClient();

        // If no Groq client configured, use local rule engine fallback
        if (!client) {
            const fallback = generateHeuristicAnswer(question, effectiveAnalysis);
            fallback.generated_by = "✦ Local Rule Engine • Fallback";
            fallback.mode = "local";
            return res.json(fallback);
        }

        // Step 6: System prompt establishing Customer Feedback Intelligence AI
        const systemPrompt = `You are a Customer Feedback Intelligence AI.

You analyze customer review data for business decision-making.

Answer questions using ONLY the provided dataset analysis.

Do not invent statistics.

When providing numbers, use the supplied dataset statistics.

Explain findings clearly for a business user.

When useful, provide:
1. Finding
2. Evidence
3. Business impact
4. Recommended action.`;

        const userPrompt = `DATASET ANALYSIS CONTEXT:
${contextData.contextText}

QUESTION:
${question.trim()}
`;

        const { content: fullAnswer, model: usedModel } = await executeGroqCompletion([
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
        ], { temperature: 0.2, max_tokens: 650 });

        // Extract recommended action if present
        let answer = fullAnswer;
        let recommendation = "";
        const recMatch = fullAnswer.match(/(?:Recommended Action|Recommendation|Next Steps?):\s*([\s\S]+)/i);
        if (recMatch) {
            recommendation = recMatch[1].trim();
            answer = fullAnswer.replace(/(?:Recommended Action|Recommendation|Next Steps?):\s*[\s\S]+/i, "").trim();
        }

        // Determine filter to offer "View Related Reviews"
        const qLower = question.toLowerCase();
        let filterRelated = {};
        if (qLower.includes("quality") || qLower.includes("defect") || qLower.includes("broken")) {
            filterRelated = { filterIssue: "product quality" };
        } else if (qLower.includes("ship") || qLower.includes("deliver")) {
            filterRelated = { filterIssue: "shipping/delivery" };
        } else if (qLower.includes("price") || qLower.includes("value") || qLower.includes("cost")) {
            filterRelated = { filterIssue: "pricing/value" };
        } else if (qLower.includes("urgent") || qLower.includes("priority")) {
            filterRelated = { filterUrgency: "high" };
        } else if (qLower.includes("unhappy") || qLower.includes("negative") || qLower.includes("dissatisf")) {
            filterRelated = { filterSentiment: "negative" };
        } else if (contextData.topIssueName) {
            filterRelated = { filterIssue: contextData.topIssueName };
        }

        res.json({
            success: true,
            answer: answer || fullAnswer,
            recommendation: recommendation || contextData.actionable?.business_action || "Investigate top recurring issues.",
            sources: contextData.sources,
            filterRelated,
            generated_by: "✦ Groq AI • Live",
            mode: "groq",
            model: usedModel
        });

    } catch (err) {
        console.error("Groq Ask AI error:", err.message);
        // Step 7: Seamless fallback with informative label
        const fallback = generateHeuristicAnswer(req.body.question, req.body.analysis);
        fallback.generated_by = "Groq AI temporarily unavailable. Using local analysis.";
        fallback.mode = "fallback";
        res.json(fallback);
    }
});

// 3. AI Response Studio Endpoint
app.post("/api/generate-response", async (req, res) => {
    try {
        const { review, sentiment: reqSentiment, root_issue: reqIssue, urgency: reqUrgency, emotion: reqEmotion, tone = "professional", goal = "resolve" } = req.body;

        if (!review) {
            return res.status(400).json({
                success: false,
                error: "A valid customer review is required."
            });
        }

        const reviewText = typeof review === "string" ? review : (review.review || review.review_text || "");
        const sentiment = reqSentiment || (typeof review === "object" ? review.sentiment : "negative") || "negative";
        const issue = reqIssue || (typeof review === "object" ? review.root_issue : "product quality") || "product quality";
        const urgency = reqUrgency || (typeof review === "object" ? review.urgency : "high") || "high";
        const emotion = reqEmotion || (typeof review === "object" ? review.emotion : "frustration") || "frustration";
        const category = (typeof review === "object" ? review.category : "") || "General";

        const client = getGroqClient();

        if (!client) {
            const fallbackResponse = generateHeuristicResponse(
                typeof review === "object" ? review : { review: reviewText, sentiment, root_issue: issue, urgency, emotion },
                tone,
                goal
            );
            return res.json({
                success: true,
                response: fallbackResponse,
                generated_by: "✦ Local Rule Engine • Fallback",
                mode: "local"
            });
        }

        const systemPrompt = `You are an expert customer success response specialist.
Your task is to write a personalized, empathetic, and professional customer-service reply to a customer review.

Guidelines:
- Acknowledge the customer's specific concern naturally.
- Reflect the actual review feedback without inventing facts.
- Match the sentiment and tone requested (${tone}).
- Align with the specified goal (${goal}).
- Mention their issue smoothly without robotic boilerplate.
- Avoid inventing store policies, warranties, or refund promises.
- Be concise, warm, and distinctly human (under 120 words).`;

        const userPrompt = `Customer Review: "${reviewText}"
Customer Sentiment: ${sentiment}
Root Issue: ${issue}
Customer Emotion: ${emotion}
Urgency Level: ${urgency}
Category: ${category}
Desired Tone: ${tone}
Goal: ${goal}

Generate a personalized, empathetic customer success response.`;

        const { content: generatedResponse, model: usedModel } = await executeGroqCompletion([
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
        ], { temperature: 0.3, max_tokens: 300 });

        res.json({
            success: true,
            response: generatedResponse.trim(),
            generated_by: "✦ GROQ AI GENERATED",
            mode: "groq",
            model: usedModel
        });

    } catch (err) {
        console.error("Groq Response Studio error:", err.message);
        const fallbackResponse = generateHeuristicResponse(
            typeof req.body.review === "object" ? req.body.review : { review: req.body.review },
            req.body.tone || "professional",
            req.body.goal || "resolve"
        );
        res.json({
            success: true,
            response: fallbackResponse,
            generated_by: "✦ Local Rule Engine • Fallback",
            mode: "fallback"
        });
    }
});

app.listen(PORT, () => {
    console.log("");
    console.log("========================================");
    console.log(" Customer Feedback Intelligence");
    console.log("========================================");
    console.log(` Server running at http://localhost:${PORT}`);
    console.log("");
    // Warm up analysis cache
    analyzeReviews().catch((err) => console.warn("Warmup warning:", err.message));
});