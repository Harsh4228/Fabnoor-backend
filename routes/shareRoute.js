// Link previews (WhatsApp, Facebook, ...) don't run JavaScript, so the storefront
// sends their bots here for a product's title, text and picture.
import mongoose from "mongoose";
import productModel from "../models/productModel.js";

const SITE = process.env.SITE_URL || "https://www.fabnoor.com";

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default async function shareProduct(req, res) {
  try {
    const { id } = req.params;
    const product = mongoose.isValidObjectId(id)
      ? await productModel.findById(id).select("name description variants").lean()
      : null;
    if (!product) return res.status(404).send("Product not found");

    const image = (product.variants || []).find((v) => !v.hidden && v.images?.[0])?.images[0];
    const title = escapeHtml(`${product.name} | Fabnoor`);
    const description = escapeHtml(String(product.description || "").slice(0, 200));
    const url = `${SITE}/product/${product._id}`;
    const preview = image?.replace("/upload/", "/upload/f_jpg,q_auto,c_limit,w_1200/");

    res.set("Cache-Control", "public, max-age=600").send(`<!doctype html>
<html lang="en"><head><meta charset="UTF-8" />
<title>${title}</title>
<meta name="description" content="${description}" />
<meta property="og:type" content="product" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${description}" />
<meta property="og:url" content="${url}" />
${preview ? `<meta property="og:image" content="${escapeHtml(preview)}" />` : ""}
<meta name="twitter:card" content="summary_large_image" />
</head><body><a href="${url}">${title}</a></body></html>`);
  } catch (error) {
    console.error("Share preview error:", error.message);
    res.status(500).send("Preview unavailable");
  }
}
