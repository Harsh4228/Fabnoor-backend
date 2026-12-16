import validator from "validator";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import dns from "dns";
import crypto from "crypto";
import { promisify } from "util";
import userModel from "../models/userModel.js";
import { sendWelcomeEmail, sendResetOtpEmail } from "../config/emailService.js";

const resolveMx = promisify(dns.resolveMx);

/* ================= TOKEN ================= */
const createToken = (user) => {
  return jwt.sign(
    {
      id: user._id,
      role: user.role,
      email: user.email,
    },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
};

// Same answer for a wrong email and a wrong password, so accounts can't be probed.
const findForLogin = async (email, password) => {
  if (typeof email !== "string" || typeof password !== "string") return null;
  const user = await userModel.findOne({ email });
  if (!user || !(await bcrypt.compare(password, user.password))) return null;
  return user;
};

/* ================= USER LOGIN ================= */
const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await findForLogin(email, password);
    if (!user) {
      return res.json({ success: false, message: "Invalid email or password" });
    }

    const token = createToken(user);
    res.locals.loginOk = true;

    return res.json({
      success: true,
      token,
      user: {
        id: user._id,
        name: user.name,
        role: user.role,
      },
    });
  } catch (error) {
    console.log(error);
    return res.json({ success: false, message: error.message });
  }
};

/* ================= USER REGISTER ================= */
const registerUser = async (req, res) => {
  try {
    const { name, email, password, mobile, shopName } = req.body;

    // Validate required fields are not just whitespace
    if (!name || name.trim() === "") {
      return res.json({ success: false, message: "Name is required" });
    }
    if (!shopName || shopName.trim() === "") {
      return res.json({ success: false, message: "Shop Name is required" });
    }
    if (!mobile || mobile.trim() === "") {
      return res.json({ success: false, message: "Mobile number is required" });
    }

    const exists = await userModel.findOne({ email });
    if (exists) {
      return res.json({ success: false, message: "User already exists" });
    }

    if (!validator.isEmail(email)) {
      return res.json({ success: false, message: "Please enter a valid email" });
    }

    // ✅ Domain Validity Check (MX Records)
    const domain = email.split('@')[1];
    try {
      const mxRecords = await resolveMx(domain);
      if (!mxRecords || mxRecords.length === 0) {
        return res.json({ success: false, message: "Email domain is invalid or cannot receive emails" });
      }
    } catch (err) {
      console.warn(`[dns-check] MX lookup failed for ${domain}:`, err.message);
      return res.json({ success: false, message: "Could not verify email domain" });
    }

    if (password.length < 8) {
      return res.json({
        success: false,
        message: "Password must be at least 8 characters",
      });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const user = await userModel.create({
      name,
      email,
      mobile,
      shopName,
      password: hashedPassword,
      role: "user", // ✅ default role
    });

    // Fire-and-forget background job: send the welcome email
    sendWelcomeEmail(user.email, user.name).catch(err => console.error("Welcome email failed:", err));

    const token = createToken(user);

    return res.json({
      success: true,
      token,
      user: {
        id: user._id,
        name: user.name,
        role: user.role,
        mobile: user.mobile,
        shopName: user.shopName,
      },
    });
  } catch (error) {
    console.log(error);
    return res.json({ success: false, message: error.message });
  }
};

/* ================= ADMIN LOGIN ================= */
const adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await findForLogin(email, password);
    if (!user) {
      return res.json({ success: false, message: "Invalid email or password" });
    }

    // ✅ ENSURE USER IS ADMIN
    if (user.role !== "admin") {
      return res.json({ success: false, message: "Admin access only" });
    }

    const token = createToken(user);
    res.locals.loginOk = true;

    return res.json({
      success: true,
      token,
      user: {
        id: user._id,
        name: user.name,
        role: user.role,
        mobile: user.mobile,
      },
    });
  } catch (error) {
    console.log(error);
    return res.json({ success: false, message: error.message });
  }
};



/* ================= GET LOGGED-IN USER ================= */
const getProfile = async (req, res) => {
  try {
    const user = await userModel.findById(req.user._id).select("-password");
    res.json({ success: true, user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= UPDATE PROFILE ================= */
const updateProfile = async (req, res) => {
  try {
    const { name, mobile, dob, gender, address, shopName } = req.body;

    // Check mobile if provided
    if (mobile && mobile.length !== 10) {
      return res.json({ success: false, message: "Invalid mobile number" });
    }

    const updateFields = { name, mobile };
    if (dob !== undefined) updateFields.dob = dob;
    if (gender !== undefined) updateFields.gender = gender;
    if (address !== undefined) updateFields.address = address;
    if (shopName !== undefined) updateFields.shopName = shopName;

    const user = await userModel.findByIdAndUpdate(
      req.user._id,
      updateFields,
      { new: true }
    ).select("-password");

    res.json({ success: true, user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= GET ALL USERS (ADMIN) ================= */
const getAllUsers = async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 0;

    const totalCount = await userModel.countDocuments({});

    let usersQuery = userModel.find({}).select("-password").sort({ createdAt: -1 });

    if (limit > 0) {
      usersQuery = usersQuery.skip((page - 1) * limit).limit(limit);
    }

    const users = await usersQuery;

    res.json({ success: true, users, totalCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= GET USER FULL DETAILS (ADMIN) ================= */
const getUserFullDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await userModel.findById(id).select("-password").lean();

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    // Since we also need to pull up this user's orders, import orderModel dynamically or ensure it's available.
    // For simplicity, we can just use mongoose.model('order') which works because orderModel is already registered.
    const orderModel = mongoose.model('order');
    const orders = await orderModel.find({ userId: id }).sort({ createdAt: -1 }).lean();

    // Fetch products in the user's cart and wishlist so the admin panel can display them
    const cartData = user.cartData || {};
    const productIds = new Set();
    for (const key in cartData) {
      if (cartData[key].quantity > 0) {
        const pid = key.includes("::") ? key.split("::")[0] : key;
        if (pid) productIds.add(pid);
      }
    }
    if (user.wishlist) {
      user.wishlist.forEach((w) => {
        const pid = typeof w === "string" ? w : w.productId;
        if (pid) productIds.add(pid.toString());
      });
    }

    const productModel = mongoose.model('product');
    const cartProducts = await productModel.find({ _id: { $in: Array.from(productIds) } }).lean();

    res.json({ success: true, user, orders, cartProducts });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= DELETE USER (ADMIN, SOFT DELETE) ================= */
const deleteUser = async (req, res) => {
  try {
    const { id } = req.body;
    const user = await userModel.findById(id);

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    // Free up the unique `email` so a new signup can reuse it while trashed.
    user.originalEmail = user.originalEmail || user.email;
    user.email = `deleted_${Date.now()}_${user.email}`;
    await user.softDelete(req.user?._id);

    res.json({ success: true, message: "User deleted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= TRASH: LIST DELETED USERS (ADMIN) ================= */
const listDeletedUsers = async (req, res) => {
  try {
    const users = await userModel
      .find({ isDeleted: true })
      .select("-password")
      .sort({ deletedAt: -1 });
    res.json({ success: true, users });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= TRASH: RESTORE USER (ADMIN) ================= */
const restoreUser = async (req, res) => {
  try {
    const { id } = req.body;
    const user = await userModel.findOne({ _id: id, isDeleted: true });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found in trash" });
    }

    const restoredEmail = user.originalEmail || user.email;
    const clash = await userModel.findOne({ email: restoredEmail, _id: { $ne: user._id } });
    if (clash) {
      return res.status(409).json({
        success: false,
        message: `Cannot restore: email "${restoredEmail}" is already in use by another account.`,
      });
    }

    user.email = restoredEmail;
    user.originalEmail = undefined;
    await user.restore();

    res.json({ success: true, message: "User restored" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= TRASH: PERMANENTLY DELETE USER (ADMIN) ================= */
const permanentlyDeleteUser = async (req, res) => {
  try {
    const { id } = req.body;
    const user = await userModel.findOne({ _id: id, isDeleted: true });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found in trash" });
    }
    await user.deleteOne();
    res.json({ success: true, message: "User permanently deleted" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= MAKE USER ADMIN (ADMIN) ================= */
const makeAdmin = async (req, res) => {
  try {
    const { id } = req.body;

    // Check if the user trying to perform this action is an admin (redundant but safe)
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: "Not authorized. Only admins can assign roles." });
    }

    const user = await userModel.findById(id);

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (user.role === 'admin') {
      return res.json({ success: false, message: "User is already an Admin" });
    }

    user.role = 'admin';
    await user.save();

    res.json({ success: true, message: `${user.name} has been promoted to Admin successfully` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= REMOVE USER ADMIN (ADMIN) ================= */
const removeAdmin = async (req, res) => {
  try {
    const { id } = req.body;

    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: "Not authorized. Only admins can modify roles." });
    }

    if (req.user._id.toString() === id) {
      return res.status(403).json({ success: false, message: "You cannot revoke your own Admin privileges." });
    }

    const user = await userModel.findById(id);

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    // Optional: Protect the super/main admin from being removed
    if (user.email === 'Fabnoor.nikunj@gmail.com') {
      return res.json({ success: false, message: "Cannot remove the Principal Super Admin" });
    }

    if (user.role === 'user') {
      return res.json({ success: false, message: "User is already a regular User" });
    }

    user.role = 'user';
    await user.save();

    res.json({ success: true, message: `${user.name}'s Admin privileges have been revoked` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= REQUEST RESET OTP ================= */
const OTP_TTL = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

const requestResetOtp = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== "string") {
      return res.json({ success: false, message: "Email is required" });
    }

    // Same reply whether or not the account exists.
    const reply = {
      success: true,
      message: "If an account exists for this email, an OTP has been sent",
    };

    const user = await userModel.findOne({ email });
    if (!user) return res.json(reply);

    user.resetOtp = crypto.randomInt(100000, 1000000).toString();
    user.resetOtpExpireAt = Date.now() + OTP_TTL;
    user.resetOtpAttempts = 0;
    await user.save();

    const emailSent = await sendResetOtpEmail(user.email, user.resetOtp);
    if (!emailSent) {
      return res.json({
        success: false,
        message: "Failed to send OTP email. Please try again later.",
      });
    }

    return res.json(reply);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/* ================= RESET PASSWORD ================= */
const resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    if (![email, otp, newPassword].every((v) => typeof v === "string" && v)) {
      return res.json({ success: false, message: "Missing required fields" });
    }

    if (newPassword.length < 8) {
      return res.json({ success: false, message: "Password must be at least 8 characters" });
    }

    // Count the attempt first, atomically, so parallel guesses can't slip past.
    const user = await userModel.findOneAndUpdate(
      {
        email,
        resetOtp: { $ne: "" },
        resetOtpExpireAt: { $gt: Date.now() },
        resetOtpAttempts: { $not: { $gte: MAX_OTP_ATTEMPTS } },
      },
      { $inc: { resetOtpAttempts: 1 } },
      { new: true }
    );

    if (!user || user.resetOtp !== otp.trim()) {
      return res.json({
        success: false,
        message: "Invalid or expired OTP. Request a new one if this keeps happening.",
      });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    user.resetOtp = "";
    user.resetOtpExpireAt = 0;
    user.resetOtpAttempts = 0;
    user.passwordChangedAt = new Date();
    await user.save();

    res.json({ success: true, message: "Password reset successfully. Please login." });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export { loginUser, registerUser, adminLogin, getProfile, updateProfile, getAllUsers, getUserFullDetails, deleteUser, makeAdmin, removeAdmin, requestResetOtp, resetPassword, listDeletedUsers, restoreUser, permanentlyDeleteUser };
