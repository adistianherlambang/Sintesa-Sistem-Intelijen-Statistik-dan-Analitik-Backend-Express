import BillingTransaction from "../../db/models/BillingTransaction.js";
import Subscription from "../../db/models/Subscription.js";
import PackagePlan from "../../db/models/PackagePlan.js";
import {
  createBayarGGPayment,
  checkBayarGGPayment,
} from "../../services/paymentService.js";
import { logActivity } from "./activityController.js";

// Subscription Plans config fallback
const PLANS = {
  wa_only_monthly: {
    name: "Bot WhatsApp Only (Bulanan)",
    amount: 50000,
    quota: 30,
    durationDays: 30,
  },
  wa_only_yearly: {
    name: "Bot WhatsApp Only (Tahunan)",
    amount: 500000,
    quota: 365,
    durationDays: 365,
  },
  wa_analisis_monthly: {
    name: "Bot WhatsApp + Analisis (Bulanan)",
    amount: 60000,
    quota: 10,
    durationDays: 30,
  },
  wa_analisis_yearly: {
    name: "Bot WhatsApp + Analisis (Tahunan)",
    amount: 600000,
    quota: 10,
    durationDays: 365,
  },
};

/**
 * Get active subscription packages for users
 */
export const getAvailablePackages = async () => {
  const packages = await PackagePlan.find({
    planId: { $ne: "free_user" },
    isActive: true,
  })
    .sort({ amount: 1 })
    .lean();

  return packages;
};

// Temporary flag: set to false when payment gateway is ready
export const PAYMENT_GATEWAY_UNAVAILABLE = true;

/**
 * Initiate subscription upgrade and generate payment QRIS
 */
export const initiatePayment = async (userId, planId) => {
  if (PAYMENT_GATEWAY_UNAVAILABLE) {
    const err = new Error("Payment gateway unavailable");
    err.statusCode = 503;
    throw err;
  }

  if (!userId || !planId) {
    throw new Error("userId dan planId wajib diisi");
  }

  // Look up plan in database first, fallback to static PLANS
  const dbPlan = await PackagePlan.findOne({ planId, isActive: true }).lean();
  const staticPlan = PLANS[planId];

  const planName = dbPlan?.name || staticPlan?.name || planId;
  const planAmount = dbPlan?.amount ?? staticPlan?.amount;
  const planQuota = dbPlan?.quota ?? staticPlan?.quota ?? 30;
  const planDurationDays = dbPlan?.durationDays ?? staticPlan?.durationDays ?? 30;

  if (planAmount === undefined || planAmount === null) {
    throw new Error("Paket langganan tidak valid atau tidak aktif");
  }

  // 1. Create a pending Subscription (not active yet)
  const expiredAt = new Date();
  expiredAt.setDate(expiredAt.getDate() + planDurationDays);

  const pendingSub = new Subscription({
    userId,
    subscriptionId: planId,
    status: "pending",
    startedAt: new Date(),
    expiredAt,
    quota: planQuota,
  });
  await pendingSub.save();

  // 2. Call bayar.gg payment service
  const description = `Pembayaran Upgrade Paket ${planName}`;
  const paymentData = await createBayarGGPayment(planAmount, description);

  // 3. Create a pending BillingTransaction
  const transaction = new BillingTransaction({
    userId,
    subscriptionId: pendingSub._id,
    invoiceId: paymentData.invoice_id,
    amount: planAmount,
    finalAmount: paymentData.final_amount,
    paymentUrl: paymentData.payment_url,
    qrisImageUrl:
      paymentData.qris_dynamic_image_url || paymentData.qris_static_image_url,
    status: "pending",
  });
  await transaction.save();

  await logActivity(userId, `Menunggu pembayaran paket: ${planName}`);

  return {
    transaction,
    payment: {
      invoiceId: paymentData.invoice_id,
      finalAmount: paymentData.final_amount,
      paymentUrl: paymentData.payment_url,
      qrisImageUrl:
        paymentData.qris_dynamic_image_url || paymentData.qris_static_image_url,
      expiresAt: paymentData.expires_at,
    },
  };
};

/**
 * Check payment status of an invoice and activate subscription if paid
 */
export const verifyPayment = async (userId, invoiceId) => {
  if (!userId || !invoiceId) {
    throw new Error("userId dan invoiceId wajib diisi");
  }

  const transaction = await BillingTransaction.findOne({ invoiceId });
  if (!transaction) {
    throw new Error("Invoice tidak ditemukan");
  }

  if (transaction.userId.toString() !== userId.toString()) {
    throw new Error("Akses ditolak. Invoice bukan milik Anda.");
  }

  // If already paid, return early
  if (transaction.status === "paid") {
    const sub = await Subscription.findById(transaction.subscriptionId);
    return { transaction, subscription: sub };
  }

  // Call check-payment bayar.gg API
  const checkData = await checkBayarGGPayment(invoiceId);

  if (checkData.status === "paid") {
    // 1. Update Transaction to paid
    transaction.status = "paid";
    transaction.paidAt = checkData.paid_at
      ? new Date(checkData.paid_at)
      : new Date();
    await transaction.save();

    // 2. Find and activate Subscription
    const subscription = await Subscription.findById(
      transaction.subscriptionId,
    );
    if (subscription) {
      // Deactivate any other active subscriptions
      await Subscription.updateMany(
        { userId, status: "active", _id: { $ne: subscription._id } },
        { $set: { status: "expired" } },
      );

      subscription.status = "active";
      subscription.startedAt = new Date();

      const dbPlan = await PackagePlan.findOne({
        planId: subscription.subscriptionId,
      }).lean();
      const plan = dbPlan || PLANS[subscription.subscriptionId];
      if (plan) {
        const expiredAt = new Date();
        const duration = plan.durationDays ?? 30;
        expiredAt.setDate(expiredAt.getDate() + duration);
        subscription.expiredAt = expiredAt;
        subscription.quota = plan.quota ?? 30;
      }
      await subscription.save();

      await logActivity(
        userId,
        `Pembayaran berhasil. Paket ${plan ? plan.name : subscription.subscriptionId} aktif.`,
      );
      return { transaction, subscription };
    }
  }

  return {
    transaction,
    message: `Status pembayaran saat ini: ${checkData.status}`,
  };
};

/**
 * Get billing transactions history for a user
 */
export const getBillingHistory = async (userId) => {
  if (!userId) {
    throw new Error("userId wajib diisi");
  }

  return await BillingTransaction.find({ userId })
    .populate("subscriptionId")
    .sort({ createdAt: -1 })
    .lean();
};
