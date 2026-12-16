import mongoose from "mongoose";
import productModel from "../models/productModel.js";
import globalDiscountModel from "../models/globalDiscountModel.js";
import { findVariantIndex } from "./variants.js";

/**
 * Builds the order lines from the database. Only productId, variant identity and
 * quantity are taken from the client; name, price, sizes and image are ours.
 */
export const buildOrder = async (items, clientTotal) => {
  if (!Array.isArray(items) || !items.length) throw new Error("Cart is empty");

  const discountDoc = await globalDiscountModel.findOne();
  const lines = [];
  const requested = new Map(); // "productId:variantIndex" -> quantity
  let total = 0;

  for (const item of items) {
    const pid = String(item?.productId ?? "");
    const quantity = Number(item?.quantity);
    if (!mongoose.isValidObjectId(pid)) throw new Error("Invalid item in cart");
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Invalid quantity in cart");

    const product = await productModel.findById(pid).lean();
    if (!product) {
      throw new Error("A product in your cart is no longer available. Please remove it.");
    }

    const idx = findVariantIndex(product.variants, item);
    const variant = product.variants[idx];
    if (!variant || variant.hidden) {
      throw new Error(`${product.name}: the selected colour is no longer available.`);
    }

    const key = `${pid}:${idx}`;
    const wanted = (requested.get(key) || 0) + quantity;
    requested.set(key, wanted);
    const stock = Number(variant.stock || 0);
    if (wanted > stock) {
      throw new Error(
        stock > 0
          ? `Only ${stock} pack(s) of ${product.name} (${variant.color}) are left.`
          : `${product.name} (${variant.color}) is out of stock.`
      );
    }

    const fabric = variant.fabric || variant.type || "";
    const pieces = Math.max(variant.sizes?.length || 1, 1);
    const discount = discountDoc?.isActive
      ? discountDoc.discountPercentage || 0
      : product.discount || 0;
    const price = Number(variant.price || 0) * pieces * (1 - discount / 100);
    total += price * quantity;

    lines.push({
      productId: product._id,
      name: product.name,
      code: variant.code || "",
      color: variant.color,
      fabric,
      type: fabric,
      size: variant.sizes?.length ? variant.sizes : [fabric],
      quantity,
      price,
      image: variant.images?.[0] || "",
    });
  }

  const amount = Math.round(total);
  if (amount !== Number(clientTotal)) {
    throw new Error(
      `Price mismatch. The product prices have been updated. Expected: ₹${amount}, Received: ₹${clientTotal}. Please refresh your cart.`
    );
  }

  return { lines, amount };
};

const locate = async (line) => {
  const product = await productModel.findById(line.productId).lean();
  if (!product) return null;
  const idx = findVariantIndex(product.variants, line);
  return idx === -1 ? null : { product, idx };
};

// Adds `sign * quantity` to each line's variant stock, never going below zero.
const adjustStock = async (items, sign) => {
  for (const line of items || []) {
    try {
      const found = await locate(line);
      if (!found) {
        console.warn(`[stock] no matching variant for product ${line.productId}`);
        continue;
      }
      const field = `variants.${found.idx}.stock`;
      const current = Number(found.product.variants[found.idx].stock || 0);
      const change = Math.max(sign * Number(line.quantity || 1), -current);
      await productModel.updateOne({ _id: line.productId }, { $inc: { [field]: change } });
    } catch (err) {
      console.error(`[stock] error for product ${line?.productId}:`, err.message);
    }
  }
};

export const deductStock = (items) => adjustStock(items, -1);
export const restoreStock = (items) => adjustStock(items, 1);

/**
 * Takes stock for every line, or none of them. The `$gte` condition makes two
 * simultaneous orders for the last pack impossible.
 */
export const reserveStock = async (lines) => {
  const taken = [];
  for (const line of lines) {
    const found = await locate(line);
    const field = found && `variants.${found.idx}.stock`;
    const result = found && await productModel.updateOne(
      { _id: line.productId, [field]: { $gte: line.quantity } },
      { $inc: { [field]: -line.quantity } }
    );
    if (!result?.modifiedCount) {
      await restoreStock(taken);
      throw new Error(`${line.name} (${line.color}) just went out of stock.`);
    }
    taken.push(line);
  }
};
