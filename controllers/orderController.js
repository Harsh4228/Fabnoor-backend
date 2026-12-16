import orderModel from "../models/orderModel.js";
import userModel from "../models/userModel.js";
import productModel from "../models/productModel.js";
import globalDiscountModel from "../models/globalDiscountModel.js";
import { buildOrder, deductStock, restoreStock, reserveStock } from "../utils/orders.js";
import { escapeRegex } from "../utils/security.js";
import Razorpay from "razorpay";
import crypto from "crypto";

import { sendOrderEmail, sendInvoiceEmail } from "../config/emailService.js";
import { generateInvoice } from "../config/invoiceGenerator.js";
import { generateOrderSlip } from "../config/orderSlipGenerator.js";

/* =========================
   GLOBAL CONFIG
========================= */
const currency = "INR";

let razorpayInstance = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpayInstance = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
} else {
  console.log("Razorpay not configured: skipping initialization");
}

/* =========================
   PLACE ORDER (COD)
========================= */
const placeOrder = async (req, res) => {
  try {
    const { items, amount, address } = req.body;

    // If we are running in limited debug mode, fail fast with a clear status so callers
    // don't misinterpret the problem as an auth issue (401). This avoids confusion when
    // SKIP_DB=true is used to run the server without DB services.
    if (process.env.SKIP_DB === "true") {
      console.warn('[order] Attempt to place COD order while SKIP_DB=true - DB disabled for limited checks');
      return res.status(503).json({
        success: false,
        message: "Server running in limited debug mode (SKIP_DB=true); order placement is disabled. Enable DB to perform order operations.",
      });
    }

    // Log whether an Authorization header was present (mask not logged here to avoid leaking tokens)
    console.log('[order] placeOrder called - Authorization header present:', !!req.headers?.authorization);

    // ✅ ENFORCE PRICE VALIDATION
    let lines;
    try {
      ({ lines } = await buildOrder(items, amount));
    } catch (validationErr) {
      return res.status(400).json({
        success: false,
        message: validationErr.message,
      });
    }

    if (!req.user || !req.user._id) {
      console.warn('[order] User not authenticated - request headers:', {
        authHeaderPresent: !!req.headers?.authorization,
        ip: req.ip || req.connection?.remoteAddress,
      });
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    // Prevent accidental duplicate orders in quick succession
    const recent = await orderModel.findOne({
      userId: req.user._id,
      amount,
      createdAt: { $gte: new Date(Date.now() - 30 * 1000) },
    });

    if (recent) {
      return res.status(409).json({ success: false, message: "Duplicate order detected. If this was not intended, please check your orders." });
    }

    try {
      await reserveStock(lines);
    } catch (stockErr) {
      return res.status(409).json({ success: false, message: stockErr.message });
    }

    let order;
    try {
      order = await orderModel.create({
        userId: req.user._id,
        items: lines,
        amount,
        address,
        paymentMethod: "COD",
        payment: false,
        status: "Order Placed",
      });
    } catch (err) {
      await restoreStock(lines);
      throw err;
    }

    // ✅ Clear cart and Save Address if empty
    const updateData = { cartData: {} };

    // Check if user has an empty address, if so, save this new address
    // Mongoose creates the address object with empty strings by default
    const isAddressEmpty = !req.user.address || !req.user.address.street || req.user.address.street.trim() === "";
    if (isAddressEmpty && address) {
      updateData.address = {
        street: address.addressLine || address.street || "",
        city: address.city || "",
        state: address.state || "",
        zipcode: address.pincode || address.zipcode || "",
        country: address.country || "",
      };

      // Also save mobile if empty
      if (!req.user.mobile && address.phone) {
        updateData.mobile = address.phone;
      }
    }

    await userModel.findByIdAndUpdate(req.user._id, updateData, { new: true });

    // ✅ Send email
    if (req.user.email) {
      // schedule order confirmation email in background to avoid blocking response
      setImmediate(() => {
        sendOrderEmail(req.user.email, lines, amount).catch((err) => {
          console.error("Background sendOrderEmail error:", err);
        });
      });
    }

    res.json({
      success: true,
      message: "Order placed successfully (COD)",
      order,
    });
  } catch (error) {
    console.error("COD order error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/* =========================
   PLACE ORDER (RAZORPAY)
========================= */
const placeOrderRazorpay = async (req, res) => {
  try {
    const { items, amount, address } = req.body;

    if (process.env.SKIP_DB === "true") {
      console.warn('[order] Attempt to create Razorpay order while SKIP_DB=true - DB disabled for limited checks');
      return res.status(503).json({
        success: false,
        message: "Server running in limited debug mode (SKIP_DB=true); razorpay order creation is disabled. Enable DB to perform order operations.",
      });
    }

    if (!req.user || !req.user._id) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    // ✅ ENFORCE PRICE VALIDATION
    let lines;
    try {
      ({ lines } = await buildOrder(items, amount));
    } catch (validationErr) {
      return res.status(400).json({
        success: false,
        message: validationErr.message,
      });
    }

    // Prevent accidental duplicate orders in quick succession
    const recent = await orderModel.findOne({
      userId: req.user._id,
      amount,
      createdAt: { $gte: new Date(Date.now() - 30 * 1000) },
    });

    if (recent) {
      return res.status(409).json({ success: false, message: "Duplicate order detected. If this was not intended, please check your orders." });
    }

    const order = await orderModel.create({
      userId: req.user._id, // ✅ FIX
      items: lines,
      amount,
      address,
      paymentMethod: "Razorpay",
      payment: false,
      status: "Payment Pending",
    });

    // ✅ Save Address if empty
    const isAddressEmpty = !req.user.address || !req.user.address.street || req.user.address.street.trim() === "";
    if (isAddressEmpty && address) {
      const updateData = {};
      updateData.address = {
        street: address.addressLine || address.street || "",
        city: address.city || "",
        state: address.state || "",
        zipcode: address.pincode || address.zipcode || "",
        country: address.country || "",
      };

      if (!req.user.mobile && address.phone) {
        updateData.mobile = address.phone;
      }
      await userModel.findByIdAndUpdate(req.user._id, updateData, { new: true });
    }

    if (!razorpayInstance) {
      return res.status(501).json({ success: false, message: "Razorpay not configured" });
    }

    const razorpayOrder = await razorpayInstance.orders.create({
      amount: amount * 100,
      currency,
      receipt: order._id.toString(),
    });

    res.json({
      success: true,
      order: razorpayOrder,
    });
  } catch (error) {
    console.error("Razorpay order error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/* =========================
   VERIFY RAZORPAY PAYMENT
========================= */
const verifyRazorpay = async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (process.env.SKIP_DB === "true") {
      console.warn('[order] Attempt to verify Razorpay payment while SKIP_DB=true - DB disabled for limited checks');
      return res.status(503).json({
        success: false,
        message: "Server running in limited debug mode (SKIP_DB=true); payment verification is disabled. Enable DB to perform order operations.",
      });
    }

    const body = razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      return res.json({
        success: false,
        message: "Payment verification failed",
      });
    }

    if (!razorpayInstance) {
      return res.status(501).json({ success: false, message: "Razorpay not configured" });
    }

    const razorpayOrder = await razorpayInstance.orders.fetch(
      razorpay_order_id
    );

    // Matching on payment:false means a replayed request changes nothing.
    const order = await orderModel.findOneAndUpdate(
      { _id: razorpayOrder.receipt, userId: req.user._id, payment: false },
      { payment: true, paymentId: razorpay_payment_id, status: "Order Placed" },
      { new: true }
    );

    if (!order) {
      return res.status(409).json({ success: false, message: "Payment already processed" });
    }

    // ✅ Clear cart
    await userModel.findByIdAndUpdate(order.userId, {
      cartData: {},
    });

    // ✅ Deduct stock (foreground — so failures are visible)
    try {
      await deductStock(order.items);
    } catch (err) {
      console.error("[stock] deductStock error (Razorpay):", err.message);
    }

    // ✅ Send email
    const user = await userModel.findById(order.userId);
    if (user?.email) {
      // send order email in background
      setImmediate(() => {
        sendOrderEmail(user.email, order.items, order.amount).catch((err) => {
          console.error("Background sendOrderEmail error:", err);
        });
      });
    }

    res.json({
      success: true,
      message: "Payment successful",
    });
  } catch (error) {
    console.error("Verify payment error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/* =========================
   ADMIN: ALL ORDERS
========================= */
const allOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 0;
    const statusFilter = req.query.status;

    const query = { status: { $ne: "Payment Pending" } };
    if (statusFilter && statusFilter !== "All") {
      query.status = statusFilter;
    }

    const totalCount = await orderModel.countDocuments(query);

    let ordersQuery = orderModel
      .find(query)
      .populate("userId", "-password") // ✅ Exclude only password to securely give admin all profile data
      .sort({ createdAt: -1 });

    if (limit > 0) {
      ordersQuery = ordersQuery.skip((page - 1) * limit).limit(limit);
    }

    const orders = await ordersQuery;

    res.json({ success: true, orders, totalCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   USER ORDERS
========================= */
const userOrders = async (req, res) => {
  try {
    const page = parseInt(req.body.page || req.query.page, 10) || 1;
    const limit = parseInt(req.body.limit || req.query.limit, 10) || 0;

    const query = { userId: req.user._id, status: { $ne: "Payment Pending" } }; // ✅ FIX
    const totalCount = await orderModel.countDocuments(query);

    let ordersQuery = orderModel
      .find(query)
      .sort({ createdAt: -1 });

    if (limit > 0) {
      ordersQuery = ordersQuery.skip((page - 1) * limit).limit(limit);
    }

    const orders = await ordersQuery;

    res.json({ success: true, orders, totalCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN: UPDATE STATUS
========================= */
const updateStatus = async (req, res) => {
  try {
    const { orderId, status } = req.body;
    const allowedStatuses = [
      "Order Placed",
      "Dispatched",
      "Out for Delivery",
      "Delivered",
      "Cancelled",
    ];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }

    const order = await orderModel.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const oldStatus = order.status;
    // Change it only if nobody else has in the meantime, so a double click
    // can't return the same stock twice.
    const changed = await orderModel.updateOne({ _id: order._id, status: oldStatus }, { status });
    if (!changed.matchedCount) {
      return res.status(409).json({ success: false, message: "This order was just updated. Please refresh." });
    }
    order.status = status;

    // ✅ AUTOMATIC STOCK MANAGEMENT
    if (oldStatus !== "Cancelled" && status === "Cancelled") {
      // 1. Moving TO Cancelled -> Restore Stock
      try {
        await restoreStock(order.items);
      } catch (err) {
        console.error("[stock] restoreStock error during cancel:", err.message);
      }
    } else if (oldStatus === "Cancelled" && status !== "Cancelled") {
      // 2. Moving OUT OF Cancelled -> Deduct Stock again
      try {
        await deductStock(order.items);
      } catch (err) {
        console.error("[stock] deductStock error during un-cancel:", err.message);
      }
    }

    // on delivery, generate and send invoice (background)
    if (status === "Delivered") {
      const user = await userModel.findById(order.userId);
      if (user?.email) {
        setImmediate(async () => {
          try {
            const invoiceBuffer = await generateInvoice(order, user);
            await sendInvoiceEmail(user.email, invoiceBuffer);
          } catch (err) {
            console.error("Background invoice/email error:", err);
          }
        });
      }
    }

    res.json({ success: true, message: "Order status updated", order });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN: UPDATE PAYMENT
========================= */
const updatePaymentStatus = async (req, res) => {
  try {
    const { orderId, payment } = req.body;

    const order = await orderModel.findByIdAndUpdate(
      orderId,
      { payment },
      { new: true }
    );

    res.json({
      success: true,
      message: "Payment status updated",
      order,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};


/* =========================
   PLACE ORDER (WHATSAPP)
========================= */
const placeOrderWhatsApp = async (req, res) => {
  try {
    const { items, amount, address } = req.body;

    if (process.env.SKIP_DB === "true") {
      return res.status(503).json({
        success: false,
        message: "Server running in limited debug mode; order placement is disabled.",
      });
    }

    if (!req.user || !req.user._id) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }

    // ✅ ENFORCE PRICE VALIDATION
    let lines;
    try {
      ({ lines } = await buildOrder(items, amount));
    } catch (validationErr) {
      return res.status(400).json({ success: false, message: validationErr.message });
    }

    // Prevent accidental duplicate orders in quick succession
    const recent = await orderModel.findOne({
      userId: req.user._id,
      amount,
      createdAt: { $gte: new Date(Date.now() - 30 * 1000) },
    });
    if (recent) {
      return res.status(409).json({ success: false, message: "Duplicate order detected." });
    }

    try {
      await reserveStock(lines);
    } catch (stockErr) {
      return res.status(409).json({ success: false, message: stockErr.message });
    }

    let order;
    try {
      order = await orderModel.create({
        userId: req.user._id,
        items: lines,
        amount,
        address,
        paymentMethod: "WhatsApp",
        payment: false,
        status: "Order Placed",
      });
    } catch (err) {
      await restoreStock(lines);
      throw err;
    }

    // ✅ Clear cart and save address if user has none
    const updateData = { cartData: {} };
    const isAddressEmpty = !req.user.address || !req.user.address.street || req.user.address.street.trim() === "";
    if (isAddressEmpty && address) {
      updateData.address = {
        street: address.addressLine || address.street || "",
        city: address.city || "",
        state: address.state || "",
        zipcode: address.pincode || address.zipcode || "",
        country: address.country || "",
      };
      if (!req.user.mobile && address.phone) {
        updateData.mobile = address.phone;
      }
    }
    await userModel.findByIdAndUpdate(req.user._id, updateData, { new: true });

    res.json({
      success: true,
      message: "WhatsApp order registered",
      order,
    });
  } catch (error) {
    console.error("WhatsApp order error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};



/* =========================
   USER: DOWNLOAD WHATSAPP ORDER SLIP
========================= */
const getWhatsAppSlip = async (req, res) => {
  try {
    const { orderId } = req.params;
    const order = await orderModel.findById(orderId);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    // Only allow the order owner to download
    if (order.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const user = await userModel.findById(order.userId);
    const pdfBuffer = await generateOrderSlip(order, user);

    const filename = `order-slip-${order.orderNumber || order._id}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("Get order slip error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN: DASHBOARD STATS
========================= */
const getDashboardStats = async (req, res) => {
  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

    const validOrderQ = { status: { $ne: "Payment Pending" }, isDeleted: { $ne: true } };
    const deliveredQ  = { ...validOrderQ, status: "Delivered" };

    // Fetch low-stock threshold from settings
    const settings = await globalDiscountModel.findOne().lean();
    const lowStockThreshold = settings?.lowStockThreshold ?? 5;

    const [
      totalProducts,
      totalUsers,
      totalOrders,
      pendingOrders,
      dispatchedOrders,
      outForDeliveryOrders,
      deliveredOrders,
      cancelledOrders,
      todayOrders,
      monthOrders,
      lastMonthOrders,
      revenueAgg,
      monthRevenueAgg,
      lastMonthRevenueAgg,
      recentOrders,
      lowStockProducts,
    ] = await Promise.all([
      productModel.countDocuments(),
      userModel.countDocuments({ role: { $ne: "admin" } }),
      orderModel.countDocuments(validOrderQ),
      orderModel.countDocuments({ ...validOrderQ, status: "Order Placed" }),
      orderModel.countDocuments({ ...validOrderQ, status: "Dispatched" }),
      orderModel.countDocuments({ ...validOrderQ, status: "Out for Delivery" }),
      orderModel.countDocuments(deliveredQ),
      orderModel.countDocuments({ ...validOrderQ, status: "Cancelled" }),
      orderModel.countDocuments({ ...validOrderQ, createdAt: { $gte: startOfToday } }),
      orderModel.countDocuments({ ...validOrderQ, createdAt: { $gte: startOfMonth } }),
      orderModel.countDocuments({ ...validOrderQ, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } }),
      orderModel.aggregate([
        { $match: deliveredQ },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      orderModel.aggregate([
        { $match: { ...deliveredQ, createdAt: { $gte: startOfMonth } } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      orderModel.aggregate([
        { $match: { ...deliveredQ, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      orderModel.find(validOrderQ).sort({ createdAt: -1 }).limit(8).populate("userId", "name email"),
      productModel.aggregate([
        { $match: { isDeleted: { $ne: true } } },
        { $unwind: "$variants" },
        { $match: { "variants.stock": { $gt: 0, $lt: lowStockThreshold } } },
        { $project: { name: 1, "variants.color": 1, "variants.stock": 1, "variants.images": 1 } },
        { $limit: 5 },
      ]),
    ]);

    // Monthly revenue chart (last 6 months)
    const monthlyChart = await orderModel.aggregate([
      { $match: { ...deliveredQ, createdAt: { $gte: new Date(now.getFullYear(), now.getMonth() - 5, 1) } } },
      { $group: { _id: { year: { $year: "$createdAt" }, month: { $month: "$createdAt" } }, revenue: { $sum: "$amount" }, orders: { $sum: 1 } } },
      { $sort: { "_id.year": 1, "_id.month": 1 } },
    ]);

    res.json({
      success: true,
      stats: {
        totalProducts,
        totalUsers,
        totalOrders,
        pendingOrders,
        dispatchedOrders,
        outForDeliveryOrders,
        deliveredOrders,
        cancelledOrders,
        todayOrders,
        monthOrders,
        lastMonthOrders,
        totalRevenue: revenueAgg[0]?.total || 0,
        monthRevenue: monthRevenueAgg[0]?.total || 0,
        lastMonthRevenue: lastMonthRevenueAgg[0]?.total || 0,
        recentOrders,
        lowStockProducts,
        monthlyChart,
        lowStockThreshold,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN: DELIVERED REPORT
========================= */
const getDeliveredReport = async (req, res) => {
  try {
    const {
      from,
      to,
      paymentMethod,
      state,
      city,
      search,
      page = 1,
      limit = 50,
      exportAll,
    } = req.query;

    // ── Base match: only delivered orders ──────────────────────
    const match = { status: "Delivered" };

    if (from || to) {
      match.createdAt = {};
      if (from) match.createdAt.$gte = new Date(from);
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        match.createdAt.$lte = toDate;
      }
    }

    if (paymentMethod && paymentMethod !== "All") {
      match.paymentMethod = paymentMethod;
    }

    if (state && state !== "All") {
      match["address.state"] = { $regex: new RegExp(`^${escapeRegex(state)}$`, "i") };
    }

    if (city) {
      match["address.city"] = { $regex: new RegExp(escapeRegex(city), "i") };
    }

    // ── Fetch, search across all matches, then paginate ───────
    let orders = await orderModel
      .find(match)
      .populate("userId", "name shopName mobile email")
      .sort({ createdAt: -1 })
      .lean();

    if (search && String(search).trim()) {
      const term = String(search).trim().toLowerCase();
      orders = orders.filter((o) =>
        [
          o.orderNumber,
          o.userId?.name || o.address?.fullName,
          o.userId?.shopName,
          ...(o.items || []).map((i) => i.name),
        ].some((value) => String(value || "").toLowerCase().includes(term))
      );
    }

    const matched = orders;
    const totalCount = matched.length;

    if (exportAll !== "true") {
      const pageNum = parseInt(page, 10) || 1;
      const limitNum = parseInt(limit, 10) || 50;
      orders = matched.slice((pageNum - 1) * limitNum, pageNum * limitNum);
    }

    // ── Expand to line-item rows (one row per item per order) ──
    const rows = [];
    for (const o of orders) {
      const orderDate = o.createdAt
        ? new Date(o.createdAt).toISOString().split("T")[0]
        : "";
      const customerName = o.userId?.name || o.address?.fullName || "—";
      const shopName     = o.userId?.shopName || "—";
      const phone        = o.userId?.mobile || o.address?.phone || "—";
      const email        = o.userId?.email || "—";
      const addrCity     = o.address?.city || "—";
      const addrState    = o.address?.state || "—";
      const addrLine     = o.address?.addressLine || "—";
      const pincode      = o.address?.pincode || "—";

      for (const item of o.items || []) {
        const unitPrice  = Number(item.price) || 0;
        const qty        = Number(item.quantity) || 1;
        rows.push({
          orderId:        o._id.toString(),
          orderNumber:    o.orderNumber || o._id.toString(),
          orderDate,
          customerName,
          shopName,
          phone,
          email,
          city:           addrCity,
          state:          addrState,
          addressLine:    addrLine,
          pincode,
          productName:    item.name || "—",
          color:          item.color || "—",
          fabric:         item.fabric || item.type || "—",
          sizes:          (item.size || []).join(", "),
          quantity:       qty,
          unitPrice,
          lineTotal:      unitPrice * qty,
          paymentMethod:  o.paymentMethod || "—",
          paymentStatus:  o.payment ? "Paid" : "Unpaid",
          orderTotal:     o.amount || 0,
        });
      }
    }

    // ── Summary stats (computed from all filtered orders, not just page) ──
    const allForSummary = matched;

    let sumOrders  = 0;
    let sumRevenue = 0;
    let sumItems   = 0;
    const customerSet = new Set();
    const stateSet    = new Set();

    for (const o of allForSummary) {
      sumOrders++;
      sumRevenue += Number(o.amount) || 0;
      for (const item of o.items || []) {
        sumItems += Number(item.quantity) || 1;
      }
      if (o.userId) customerSet.add(String(o.userId._id));
      if (o.address?.state) stateSet.add(o.address.state);
    }

    // ── Distinct states for filter dropdown ──
    const allStates = await orderModel.distinct("address.state", { status: "Delivered" });

    res.json({
      success: true,
      rows,
      totalCount: exportAll === "true" ? rows.length : totalCount,
      summary: {
        totalOrders:    sumOrders,
        totalRevenue:   sumRevenue,
        totalItems:     sumItems,
        avgOrderValue:  sumOrders > 0 ? Math.round(sumRevenue / sumOrders) : 0,
        uniqueCustomers: customerSet.size,
      },
      states: allStates.filter(Boolean).sort(),
    });
  } catch (error) {
    console.error("getDeliveredReport error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN: SOFT DELETE ORDER
========================= */
const deleteOrder = async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ success: false, message: "Order ID is required" });

    const order = await orderModel.findById(orderId);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    await order.softDelete(req.user?._id);
    res.json({ success: true, message: "Order removed" });
  } catch (error) {
    console.error("deleteOrder error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN TRASH: LIST DELETED ORDERS
========================= */
const listDeletedOrders = async (req, res) => {
  try {
    const orders = await orderModel
      .find({ isDeleted: true })
      .populate("userId", "-password")
      .sort({ deletedAt: -1 });
    res.json({ success: true, orders });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN TRASH: RESTORE ORDER
========================= */
const restoreOrder = async (req, res) => {
  try {
    const { orderId } = req.body;
    const order = await orderModel.findOne({ _id: orderId, isDeleted: true });
    if (!order) return res.status(404).json({ success: false, message: "Order not found in trash" });
    await order.restore();
    res.json({ success: true, message: "Order restored", order });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* =========================
   ADMIN TRASH: PERMANENTLY DELETE ORDER
========================= */
const permanentlyDeleteOrder = async (req, res) => {
  try {
    const { orderId } = req.body;
    const order = await orderModel.findOne({ _id: orderId, isDeleted: true });
    if (!order) return res.status(404).json({ success: false, message: "Order not found in trash" });
    await order.deleteOne();
    res.json({ success: true, message: "Order permanently deleted" });
  } catch (error) {
    console.error("permanentlyDeleteOrder error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

export {
  placeOrder,
  placeOrderWhatsApp,
  placeOrderRazorpay,
  verifyRazorpay,
  allOrders,
  userOrders,
  updateStatus,
  updatePaymentStatus,
  getInvoice,
  getWhatsAppSlip,
  getDashboardStats,
  getDeliveredReport,
  deleteOrder,
  listDeletedOrders,
  restoreOrder,
  permanentlyDeleteOrder,
};

/* =========================
   ADMIN: DOWNLOAD INVOICE (PDF)
========================= */
const getInvoice = async (req, res) => {
  try {
    const { orderId } = req.params;
    const order = await orderModel.findById(orderId);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    const user = await userModel.findById(order.userId);
    const pdfBuffer = await generateInvoice(order, user);

    const filename = `invoice-${order.orderNumber || order._id}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("Get invoice error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};