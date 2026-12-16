import express from 'express';
import { loginUser, registerUser, adminLogin, getProfile, updateProfile, getAllUsers, getUserFullDetails, deleteUser, makeAdmin, removeAdmin, requestResetOtp, resetPassword, listDeletedUsers, restoreUser, permanentlyDeleteUser } from '../controllers/userController.js';
import authUser from '../middleware/auth.js';
import adminAuth from '../middleware/adminAuth.js';
import { loginLimiter, loginIpLimiter, otpRequestLimiter, otpIpLimiter, resetLimiter, formLimiter } from '../utils/security.js';
const router = express.Router()

const userRouter = express.Router();

router.get("/", (req, res) => {
  res.json({ status: "user route working" })
})

userRouter.post('/register', formLimiter, registerUser)
userRouter.post('/login', loginIpLimiter, loginLimiter, loginUser)
userRouter.post('/admin', loginIpLimiter, loginLimiter, adminLogin)

userRouter.post('/request-reset-otp', otpIpLimiter, otpRequestLimiter, requestResetOtp);
userRouter.post('/reset-password', resetLimiter, resetPassword);

userRouter.get("/profile", authUser, getProfile);
userRouter.post("/profile", authUser, updateProfile);

// Admin Routes
userRouter.get("/admin/users", authUser, adminAuth, getAllUsers);
userRouter.get("/admin/user/:id", authUser, adminAuth, getUserFullDetails);
userRouter.post("/admin/delete-user", authUser, adminAuth, deleteUser);
userRouter.post("/admin/make-admin", authUser, adminAuth, makeAdmin);
userRouter.post("/admin/remove-admin", authUser, adminAuth, removeAdmin);

// Trash / soft-delete management
userRouter.get("/admin/trash/list", authUser, adminAuth, listDeletedUsers);
userRouter.post("/admin/trash/restore", authUser, adminAuth, restoreUser);
userRouter.post("/admin/trash/delete", authUser, adminAuth, permanentlyDeleteUser);

export default userRouter;