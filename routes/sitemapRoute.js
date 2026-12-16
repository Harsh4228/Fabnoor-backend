import productModel from "../models/productModel.js";

const SITE = process.env.SITE_URL || "https://www.fabnoor.com";
const PAGES = ["/", "/collection", "/about", "/contact", "/delivery", "/returns", "/faq", "/privacy-policy", "/terms"];

export default async function sitemap(req, res) {
  try {
    const products = await productModel.find({}).select("_id").lean();
    const urls = [...PAGES, ...products.map((p) => `/product/${p._id}`)];
    res.type("application/xml").set("Cache-Control", "public, max-age=3600").send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map((u) => `  <url><loc>${SITE}${u}</loc></url>`).join("\n") +
      `\n</urlset>\n`
    );
  } catch (error) {
    console.error("Sitemap error:", error.message);
    res.status(500).send("Sitemap unavailable");
  }
}
