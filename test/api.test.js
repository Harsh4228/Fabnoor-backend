// End-to-end tests against a throwaway in-memory database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { io } from "socket.io-client";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 4517;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-secret";
let mongod, server, db, user, admin, product;

const call = async (url, { body, token, headers = {} } = {}) => {
  const res = await fetch(BASE + url, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
};
const tokenFor = (u) => jwt.sign({ id: u._id.toString() }, SECRET);
const stocks = async () =>
  (await db.collection("products").findOne({ _id: product.insertedId })).variants.map((v) => v.stock);
const address = { fullName: "A B", phone: "9999999999", pincode: "395001", state: "Gujarat", city: "Surat", addressLine: "1 Road" };
const line = (color, quantity, extra = {}) => ({ productId: product.insertedId.toString(), code: "D1", color, fabric: "Cotton", quantity, ...extra });
const order = (items, amount) => call("/api/order/place", { token: tokenFor(user), body: { items, amount, address } });

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("fabtest"));
  db = mongoose.connection.db;
  const password = await bcrypt.hash("password123", 4);
  const add = async (email, role) => {
    const doc = { name: role, shopName: "s", mobile: "9999999999", email, password, role, cartData: {} };
    const { insertedId } = await db.collection("users").insertOne(doc);
    return { ...doc, _id: insertedId };
  };
  user = await add("user@example.test", "user");
  admin = await add("admin@example.test", "admin");
  const variant = (color) => ({ color, fabric: "Cotton", code: "D1", price: 100, stock: 2, sizes: ["M", "L"], images: ["x.jpg"] });
  product = await db.collection("products").insertOne({
    name: "Dress", description: "d", category: ["a"], subCategory: [], discount: 0, date: 1,
    variants: [variant("Blue"), variant("Green")],
    reviews: [{ userId: user._id, orderId: user._id, userName: "u", rating: 5, comment: "ok" }],
  });

  // empty working directory: the real .env is never read
  server = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), "fab-")),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(PORT), MONGODB_URI: mongod.getUri("fabtest"), JWT_SECRET: SECRET },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
});

after(async () => {
  server?.kill();
  await mongoose.disconnect();
  await mongod?.stop();
});

test("public product data hides reviewer ids", async () => {
  const { body } = await call("/api/product/list");
  assert.equal(body.products.length, 1);
  assert.equal(body.products[0].reviews[0].userId, undefined);
  assert.equal(body.products[0].reviews[0].orderId, undefined);
});

test("search treats pattern characters as text", async () => {
  const { status, body } = await call("/api/product/list?search=" + encodeURIComponent("(a+)+$["));
  assert.equal(status, 200);
  assert.equal(body.products.length, 0);
});

test("order records the chosen colour and uses database price and name", async () => {
  const res = await order([line("Green", 1, { price: 1, name: "fake" })], 200);
  assert.equal(res.body.success, true, JSON.stringify(res.body));
  assert.equal(res.body.order.items[0].color, "Green");
  assert.equal(res.body.order.items[0].price, 200);
  assert.equal(res.body.order.items[0].name, "Dress");
  assert.deepEqual(await stocks(), [2, 1]);
});

test("order above stock, negative quantity and wrong total are refused", async () => {
  assert.equal((await order([line("Green", 2)], 400)).status, 400);
  assert.equal((await order([line("Blue", -1)], -200)).status, 400);
  assert.equal((await order([line("Blue", 1)], 1)).status, 400);
  assert.deepEqual(await stocks(), [2, 1]);
});

test("cancelling returns stock to the right colour", async () => {
  const saved = await db.collection("orders").findOne({});
  await call("/api/order/status", { token: tokenFor(admin), body: { orderId: saved._id.toString(), status: "Cancelled" } });
  assert.deepEqual(await stocks(), [2, 2]);
});

test("report search looks through every page", async () => {
  await db.collection("orders").updateMany({}, { $set: { status: "Delivered" } });
  const { body } = await call("/api/order/report?search=dress&limit=1", { token: tokenFor(admin) });
  assert.equal(body.totalCount, 1);
  assert.equal(body.summary.uniqueCustomers, 1);
});

test("hiding a variant affects only that colour", async () => {
  await call("/api/product/toggle-variant-hidden", { token: tokenFor(admin), body: { id: product.insertedId.toString(), variantCode: "D1", color: "Green", fabric: "Cotton" } });
  const doc = await db.collection("products").findOne({});
  assert.deepEqual(doc.variants.map((v) => !!v.hidden), [false, true]);
});

test("reset code dies after five wrong guesses", async () => {
  await db.collection("users").updateOne({ _id: user._id }, { $set: { resetOtp: "123456", resetOtpExpireAt: Date.now() + 60000, resetOtpAttempts: 0 } });
  const guess = (otp) => call("/api/user/reset-password", { body: { email: user.email, otp, newPassword: "newpassword1" } });
  for (let i = 0; i < 5; i++) assert.equal((await guess("000000")).body.success, false);
  assert.equal((await guess("123456")).body.success, false);
});

test("repeated wrong logins are blocked, correct ones are not counted", async () => {
  const login = (email, password) => call("/api/user/login", { body: { email, password } });
  for (let i = 0; i < 15; i++) assert.equal((await login(admin.email, "password123")).body.success, true);
  for (let i = 0; i < 10; i++) assert.equal((await login(user.email, "wrong")).status, 200);
  assert.equal((await login(user.email, "wrong")).status, 429);
});

test("live chat socket only accepts admins", async () => {
  const connect = (token) => new Promise((resolve) => {
    const socket = io(BASE, { auth: { token }, reconnection: false, transports: ["websocket"] });
    socket.on("connect", () => { socket.close(); resolve(true); });
    socket.on("connect_error", () => { socket.close(); resolve(false); });
  });
  assert.equal(await connect(undefined), false);
  assert.equal(await connect(tokenFor(user)), false);
  assert.equal(await connect(tokenFor(admin)), true);
});

test("order numbers, trash, restore and cart still work", async () => {
  const saved = await db.collection("orders").findOne({});
  assert.match(saved.orderNumber, /^FBN-\d{5}$/);
  const as = tokenFor(admin);
  const id = saved._id.toString();
  await call("/api/order/delete", { token: as, body: { orderId: id } });
  assert.equal((await call("/api/order/list", { token: as, body: {} })).body.orders.length, 0);
  await call("/api/order/trash/restore", { token: as, body: { orderId: id } });
  assert.equal((await call("/api/order/list", { token: as, body: {} })).body.orders.length, 1);
  const cart = await call("/api/cart/add", { token: tokenFor(user), body: { itemId: `${product.insertedId}::Blue::Cotton::D1`, color: "Blue" } });
  assert.equal(cart.body.success, true);
  for (const url of ["/api/order/dashboard-stats", "/api/user/admin/users", "/api/review/admin/all"]) {
    assert.equal((await call(url, { token: as })).body.success, true, url);
  }
});

test("cancelling twice at once returns stock only once", async () => {
  await db.collection("products").updateOne({}, { $set: { "variants.1.hidden": false, "variants.1.stock": 2 } });
  const placed = await call("/api/order/place", { token: tokenFor(user), body: { items: [line("Green", 2)], amount: 400, address } });
  assert.equal(placed.body.success, true, JSON.stringify(placed.body));
  const cancel = () => call("/api/order/status", { token: tokenFor(admin), body: { orderId: placed.body.order._id, status: "Cancelled" } });
  await Promise.all([cancel(), cancel(), cancel(), cancel()]);
  assert.deepEqual(await stocks(), [2, 2]);
});

test("link preview escapes text and shows no price", async () => {
  await db.collection("products").updateOne({}, { $set: { name: "<b>Dress" } });
  const res = await call(`/share/product/${product.insertedId}`);
  assert.match(res.body, /og:title/);
  assert.ok(!res.body.includes("<b>"));
  assert.ok(!/price/i.test(res.body));
  assert.equal((await call("/share/product/nonsense")).status, 404);
});

test("a category works without a photo and returns one when set", async () => {
  const as = tokenFor(admin);
  const added = await call("/api/category/add", { token: as, body: { name: "Sarees" } });
  assert.equal(added.body.category.image, "");
  await db.collection("categories").updateOne({ name: "Sarees" }, { $set: { image: "https://example.test/s.jpg" } });
  const meta = async () => (await call("/api/product/metadata")).body.categories.find((c) => c.name === "Sarees");
  assert.equal((await meta()).image, "https://example.test/s.jpg");
  await call("/api/category/update", { token: as, body: { id: added.body.category._id, name: "Sarees", removeImage: "true" } });
  assert.equal((await meta()).image, "");
});

test("sitemap and security headers", async () => {
  const res = await call("/sitemap.xml");
  assert.match(res.body, /\/product\//);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-powered-by"), null);
});
