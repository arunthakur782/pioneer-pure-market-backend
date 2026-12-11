require("dotenv").config();
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const admin = require("firebase-admin");

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Firebase Admin Initialization
// Supports either full JSON in FIREBASE_SERVICE_ACCOUNT_JSON or individual env vars
if (!admin.apps.length) {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  } else if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  ) {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
      }),
    });
  } else {
    admin.initializeApp();
  }
}

const db = admin.firestore();

// Pi Platform API Client
const PI_API_KEY = process.env.PI_API_KEY || "";
const PI_API_BASE = process.env.PI_API_BASE || "https://api.minepi.com";
const DEFAULT_COMMISSION_RATE = Number(process.env.PLATFORM_COMMISSION_RATE || 0.05); // 5% default

const piClient = axios.create({
  baseURL: PI_API_BASE,
  headers: {
    Authorization: `Key ${PI_API_KEY}`,
    "Content-Type": "application/json",
  },
});

// Automatic Commission Calculation Helper
function calculateCommission(grossAmount, customRate) {
  const amount = Number(grossAmount || 0);
  const rate =
    typeof customRate === "number" && !Number.isNaN(customRate)
      ? customRate
      : DEFAULT_COMMISSION_RATE;

  const commissionAmount = Number((amount * rate).toFixed(4));
  const sellerNetAmount = Number((amount - commissionAmount).toFixed(4));

  return {
    grossAmount: amount,
    commissionRate: rate,
    commissionAmount,
    sellerNetAmount,
  };
}

// Health Check Route
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "pioneer-pure-market-backend",
    timestamp: new Date().toISOString(),
  });
});

// Preview Commission Breakdown Route
app.post("/api/commission/preview", (req, res) => {
  const { amount, commissionRate } = req.body;
  if (typeof amount !== "number" || amount <= 0) {
    return res.status(400).json({ error: "Valid positive 'amount' is required" });
  }
  return res.json(calculateCommission(amount, commissionRate));
});

// Pi Payment Approval Route (/approve and /api/payments/approve)
async function handleApprovePayment(req, res) {
  try {
    const { paymentId, orderId, amount, commissionRate } = req.body;
    if (!paymentId) {
      return res.status(400).json({ error: "paymentId is required" });
    }

    if (!PI_API_KEY) {
      return res.status(500).json({ error: "PI_API_KEY is not configured on server" });
    }

    // Fetch payment details from Pi API to verify amount & metadata
    const piPaymentRes = await piClient.get(`/v2/payments/${paymentId}`);
    const piPaymentData = piPaymentRes.data || {};
    const verifiedAmount = Number(amount ?? piPaymentData.amount ?? 0);
    const commissionSplit = calculateCommission(verifiedAmount, commissionRate);

    // Approve payment with Pi Platform API
    await piClient.post(`/v2/payments/${paymentId}/approve`);

    const paymentRecord = {
      paymentId,
      orderId: orderId || piPaymentData.metadata?.orderId || null,
      piUsername: piPaymentData.user_uid || null,
      status: "approved",
      ...commissionSplit,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await db.collection("pi_payments").doc(paymentId).set(paymentRecord, { merge: true });

    if (paymentRecord.orderId) {
      await db
        .collection("orders")
        .doc(paymentRecord.orderId)
        .set(
          {
            paymentId,
            paymentStatus: "approved",
            commission: commissionSplit,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    }

    return res.json({
      success: true,
      paymentId,
      status: "approved",
      commission: commissionSplit,
    });
  } catch (error) {
    console.error("Approve error:", error.response?.data || error.message);
    return res.status(500).json({
      error: "Failed to approve Pi payment",
      details: error.response?.data || error.message,
    });
  }
}

// Pi Payment Completion Route (/complete and /api/payments/complete)
async function handleCompletePayment(req, res) {
  try {
    const { paymentId, txid, orderId, amount, commissionRate } = req.body;
    if (!paymentId || !txid) {
      return res.status(400).json({ error: "paymentId and txid are required" });
    }

    if (!PI_API_KEY) {
      return res.status(500).json({ error: "PI_API_KEY is not configured on server" });
    }

    // Complete payment with Pi Platform API
    const completeRes = await piClient.post(`/v2/payments/${paymentId}/complete`, { txid });
    const completedData = completeRes.data || {};

    const existingDoc = await db.collection("pi_payments").doc(paymentId).get();
    const existingData = existingDoc.exists ? existingDoc.data() : {};

    const finalAmount = Number(
      amount ?? existingData.grossAmount ?? completedData.amount ?? 0
    );
    const commissionSplit = calculateCommission(
      finalAmount,
      commissionRate ?? existingData.commissionRate
    );

    const resolvedOrderId = orderId || existingData.orderId || null;

    await db
      .collection("pi_payments")
      .doc(paymentId)
      .set(
        {
          paymentId,
          txid,
          orderId: resolvedOrderId,
          status: "completed",
          ...commissionSplit,
          completedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

    // Record automatic platform commission ledger entry
    await db.collection("commission_ledger").doc(paymentId).set(
      {
        paymentId,
        txid,
        orderId: resolvedOrderId,
        ...commissionSplit,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (resolvedOrderId) {
      await db
        .collection("orders")
        .doc(resolvedOrderId)
        .set(
          {
            paymentId,
            txid,
            paymentStatus: "completed",
            status: "Packed",
            commission: commissionSplit,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    }

    return res.json({
      success: true,
      paymentId,
      txid,
      status: "completed",
      commission: commissionSplit,
    });
  } catch (error) {
    console.error("Complete error:", error.response?.data || error.message);
    return res.status(500).json({
      error: "Failed to complete Pi payment",
      details: error.response?.data || error.message,
    });
  }
}

// Register Routes
app.post("/approve", handleApprovePayment);
app.post("/complete", handleCompletePayment);
app.post("/api/payments/approve", handleApprovePayment);
app.post("/api/payments/complete", handleCompletePayment);

// Start Server
app.listen(PORT, () => {
  console.log(`Pioneer Pure Market backend running on port ${PORT}`);
});
