import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import userModel from "../models/userModel.js";

let io = null;

/**
 * Attaches Socket.io to the existing HTTP server so the admin panel
 * can get pushed WhatsApp events (new messages, status updates) in real time.
 */
const initSocket = (server) => {
  io = new Server(server, {
    cors: { origin: "*" },
  });

  // Events carry customer numbers and messages, so only admins may connect.
  io.use(async (socket, next) => {
    try {
      const { id } = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET);
      const user = await userModel.findById(id).select("role");
      if (user?.role !== "admin") throw new Error();
      next();
    } catch {
      next(new Error("Not authorized"));
    }
  });

  io.on("connection", (socket) => {
    console.log("[socket] client connected:", socket.id);
    socket.on("disconnect", () => console.log("[socket] client disconnected:", socket.id));
  });

  return io;
};

// Safe accessor — returns null instead of throwing if sockets aren't initialized
// (e.g. during limited/debug checks), so callers can use getIO()?.emit(...).
const getIO = () => io;

export { initSocket, getIO };
