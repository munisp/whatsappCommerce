// Builds OAK's public, crawlable pages into client/public/ (static HTML, readable without JavaScript), plus
// sitemap.xml, robots.txt and the homepage's head tags + static fallback text inside index.html's #root.
//   node scripts/public-pages/build.mjs        (runs before the client build: package.json "prebuild")
// Public address: PUBLIC_SITE_URL (default the live address). Change it when OAK's production domain exists.
// Copy source: OAK-Brand/Website-Copy — every claim is on the brand's product-truth list (only live, switched-on features).
import fs from "node:fs";
import path from "node:path";

const SITE = (process.env.PUBLIC_SITE_URL || "https://wa-app.newfire.app").replace(/\/$/, "");
const ROOT = path.resolve(import.meta.dirname, "../..");
const PUB = path.join(ROOT, "client", "public");
const TODAY = new Date().toISOString().slice(0, 10);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const ORG = { "@context": "https://schema.org", "@type": "Organization", name: "OAK", alternateName: "Oja · Ahia · Kasuwa", url: SITE + "/",
  logo: SITE + "/images/oak/brand/oak-app-icon.svg", slogan: "African roots. Global standards.",
  description: "OAK is a social commerce platform for African businesses: customers browse, order and pay on WhatsApp and Telegram today, with more platforms to come, payments are held until delivery, and every verified shop can publish its own storefront website." };
const FAQ = [
  ["Do my customers need an app?", "No. They shop inside WhatsApp or Telegram, or on your storefront. Nothing to download."],
  ["How do payments work?", "You send a payment link in the chat. Payments are processed by Flutterwave and held until the order is delivered, then released to you."],
  ["How do I get my money?", "Once an order is delivered and confirmed, withdraw your earnings to your bank account from your dashboard."],
  ["Can I use my own WhatsApp number?", "Yes. Use your own WhatsApp Business number, or OAK's shared number while you start."],
  ["How is delivery confirmed?", "The customer gives the rider a PIN at the door. Your shop can also require a photo at handover."],
  ["Why do I need to be verified?", "Every shop on OAK is verified before it goes live, so customers can trust a shop they've only just met."],
  ["Can I have a website?", "Yes. Publish your own storefront from templates: products, cart, secure payment and order tracking."],
  ["Is my location stored when I use Discover?", "No. Your location is used only for the search and is never stored."],
];
const PHOTO = (n) => `/images/oak/photos/${n}-1200.webp`;
const CSS = `:root{--forest:#1F3A2D;--ivory:#F7F2E7;--brass:#B08D45;--terra:#B4552F;--indigo:#22304A;--paper:#FDFAF3;--sand:#E7DEC9;--stone:#6B6050;--gold:#D3BA7A;--charcoal:#23211C}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--charcoal);font:17px/1.6 "Hanken Grotesk",system-ui,-apple-system,"Segoe UI",Arial,sans-serif}
a{color:inherit}.wrap{max-width:1080px;margin:0 auto;padding:0 20px}.serif{font-family:Newsreader,Georgia,"Times New Roman",serif}
header{background:var(--forest);color:var(--ivory)}header .wrap{display:flex;justify-content:space-between;align-items:center;height:68px}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;font:500 24px Newsreader,Georgia,serif;letter-spacing:.06em}.brand img{width:32px;height:32px}
nav a{margin-left:18px;text-decoration:none;font-weight:600;font-size:14px}nav a.cta{background:var(--terra);color:var(--ivory);padding:10px 16px;border-radius:999px;font-size:15px}
.hero{background:var(--forest);color:var(--ivory);padding:60px 0 70px;position:relative;overflow:hidden}
.eyebrow{font-weight:650;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--gold);margin:0 0 14px}
h1{font:450 clamp(40px,7vw,76px)/1.0 Newsreader,Georgia,serif;letter-spacing:-.02em;margin:0 0 20px}h1 em{color:var(--gold)}
h2{font:450 clamp(28px,4vw,40px)/1.1 Newsreader,Georgia,serif;color:var(--forest);margin:52px 0 14px}h3{font:700 19px/1.25 inherit;margin:0 0 6px;color:var(--forest)}
.lede{font-size:clamp(18px,2.3vw,21px);max-width:660px;color:var(--sand)}
.btn{display:inline-block;background:var(--terra);color:var(--ivory);font-weight:700;font-size:19px;text-decoration:none;padding:14px 22px;border-radius:999px;margin:22px 12px 0 0}
.btn.ghost{background:none;box-shadow:inset 0 0 0 1.5px currentColor}
.weave{height:12px;background:repeating-linear-gradient(90deg,var(--indigo) 0 22px,var(--brass) 22px 26px,var(--indigo) 26px 44px,var(--terra) 44px 48px,var(--indigo) 48px 70px,var(--ivory) 70px 72px)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;margin-top:18px}.card{background:#fff;border:1px solid var(--sand);border-radius:14px;padding:20px}
.photo{width:100%;height:320px;object-fit:cover;border-radius:14px;margin-top:28px}ol.steps{padding-left:22px}ol.steps li{margin:0 0 12px}
.order{font:500 15px "JetBrains Mono",Menlo,monospace;display:flex;justify-content:space-between;border-block:1px solid var(--forest);padding:10px 0;max-width:520px;color:var(--forest)}
details{border-top:1px solid var(--sand);padding:14px 0}summary{font-weight:700;cursor:pointer;color:var(--forest)}.small{font-size:13px;color:var(--stone)}
.band{background:var(--forest);color:var(--ivory);padding:52px 0;margin-top:64px}.band h2{color:var(--ivory);margin-top:0}
footer{background:#16291F;color:var(--sand);font-size:13px;padding:28px 0}footer .wrap{display:flex;flex-wrap:wrap;gap:6px 14px}footer p{flex-basis:100%}
@media(max-width:680px){nav a:not(.cta){display:none}.photo{height:220px}}`;

function page({ slug, title, description, eyebrow, h1, lede, ctas = [], body, schema = [], photo }) {
  const url = slug ? `${SITE}/${slug}` : `${SITE}/`;
  const ld = [ORG, ...schema].map((s) => `<script type="application/ld+json">${JSON.stringify(s)}</script>`).join("\n");
  return `<!doctype html>
<html lang="en-NG"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${url}">
<meta name="theme-color" content="#1F3A2D"><meta property="og:type" content="website"><meta property="og:site_name" content="OAK"><meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE}/og/oak-og.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><link rel="icon" type="image/svg+xml" href="/images/oak/brand/favicon.svg">
<style>${CSS}</style>
${ld}
</head><body>
<header><div class="wrap"><a class="brand" href="/"><img src="/images/oak/brand/oak-mark-light.svg" alt="">OAK</a>
<nav><a href="/merchants">Merchants</a><a href="/social-commerce">Sell on social</a><a href="/storefronts">Storefronts</a><a href="/shopping">Shoppers</a><a href="/faq">FAQ</a><a class="cta" href="/">Open your shop</a></nav></div></header>
<main><section class="hero"><div class="wrap"><p class="eyebrow">${esc(eyebrow)}</p><h1>${h1}</h1><p class="lede">${lede}</p>
${ctas.map((c, i) => `<a class="btn${i ? " ghost" : ""}" href="${c[1]}">${esc(c[0])}</a>`).join("")}</div></section><div class="weave"></div>
<div class="wrap">${photo ? `<img class="photo" src="${PHOTO(photo[0])}" alt="${esc(photo[1])}" loading="lazy" width="1200" height="320">` : ""}${body}</div>
<section class="band"><div class="wrap"><h2>The market, <em class="serif" style="color:var(--gold)">in the chat.</em></h2><p>Sell where your customers already are: WhatsApp, Telegram and your own website.</p><a class="btn" href="/">Open your shop</a></div></section></main>
<footer><div class="wrap"><a href="/merchants">Merchants</a><a href="/social-commerce">Sell on social</a><a href="/whatsapp">WhatsApp</a><a href="/storefronts">Storefronts</a><a href="/shopping">Shoppers</a><a href="/discover">Discover</a><a href="/faq">FAQ</a><a href="/about">About</a>
<p>OAK · Oja · Ahia · Kasuwa — African roots. Global standards.<br>WhatsApp and Telegram are trademarks of their respective owners. Payments processed by Flutterwave.</p></div></footer>
</body></html>
`;
}

const PAGES = [
  { slug: "social-commerce", title: "Social commerce for African businesses · OAK", description: "Sell where your customers already are: WhatsApp and Telegram today, more platforms to come, and a storefront website of your own. One dashboard for every order.",
    eyebrow: "Social commerce", h1: "Sell where your <em>customers already are.</em>",
    lede: "OAK runs your shop on the platforms your customers use every day, WhatsApp and Telegram today with more platforms to come, and on a storefront website of your own. One catalogue, one dashboard, every order in one place.",
    ctas: [["Open your shop", "/"], ["Shop now", "/shopping"]], photo: ["market-traders", "Two traders exchanging produce at an outdoor market"],
    body: `<h2>Your channels</h2><div class="grid"><div class="card"><h3>WhatsApp</h3><p>Your own WhatsApp Business number, or OAK's while you start. <a href="/whatsapp">How it works</a></p></div>
<div class="card"><h3>Telegram</h3><p>The same shop and the same orders, on Telegram.</p></div><div class="card"><h3>Your website</h3><p>A storefront with your name on the door. <a href="/storefronts">Storefronts</a></p></div>
<div class="card" style="background:#22304A;color:#F7F2E7;border-color:#22304A"><h3 style="color:#F7F2E7">More platforms</h3><p>On the way.</p></div></div>
<h2>Every channel comes with</h2><div class="grid"><div class="card"><h3>Payment held until delivery</h3><p>A payment link in the conversation; the money waits until the order arrives.</p></div>
<div class="card"><h3>Delivery you can prove</h3><p>The rider confirms with the customer's PIN, and a photo if you require one.</p></div><div class="card"><h3>One dashboard</h3><p>Orders, products, invoices, payments, conversations and broadcasts. Withdraw to your bank.</p></div>
<div class="card"><h3>Get found nearby</h3><p>Shoppers find verified shops near them with OAK Discover.</p></div></div>
<p class="small">WhatsApp and Telegram are trademarks of their respective owners.</p>` },
  { slug: "merchants", title: "Sell on WhatsApp and online in Nigeria · OAK", description: "Take orders and payments inside WhatsApp and Telegram, hold payments until delivery, and publish your own storefront.",
    eyebrow: "For merchants", h1: "Sell where your <em>customers already are.</em>",
    lede: "WhatsApp and Telegram today, more platforms to come, and a storefront website of your own. Get verified, add your products, and take orders where your customers are.",
    ctas: [["Open your shop", "/"], ["Sell on social", "/social-commerce"]], photo: ["merchant-shop", "A shop owner smiling behind her counter"],
    body: `<h2>Everything your shop needs, and nothing it doesn't.</h2><div class="grid">
<div class="card"><h3>Sell on social</h3><p>Customers browse your catalogue and order on WhatsApp or Telegram, with more platforms to come. Nothing to download.</p></div>
<div class="card"><h3>Payment held until delivery</h3><p>A payment link in the same conversation; the money waits until the order arrives, then it's yours.</p></div>
<div class="card"><h3>Delivery you can prove</h3><p>A tracking link for the customer; the rider confirms handover with their PIN, and a photo if you require one.</p></div>
<div class="card"><h3>A storefront of your own</h3><p>A web shop under your name, built from templates.</p></div>
<div class="card"><h3>One place to run it</h3><p>Orders, products, invoices, payments, conversations and broadcasts. Withdraw earnings to your bank account.</p></div>
<div class="card"><h3>Verified shops</h3><p>Every shop is checked before it goes live, so customers can trust you the first time.</p></div></div>
<h2>How to start</h2><ol class="steps"><li><b>Open your shop</b> on the web, by WhatsApp or on Telegram.</li><li><b>Get verified.</b> We check your business before you go live.</li><li><b>Add products</b> with clear photos and prices.</li><li><b>Share</b> your shop link or WhatsApp number.</li><li><b>Get paid</b> when orders arrive.</li></ol>` },
  { slug: "whatsapp", title: "WhatsApp commerce: catalogue, orders and payment in the chat · OAK", description: "Customers browse, order and pay inside WhatsApp, on your own number or OAK's. Every order on one dashboard.",
    eyebrow: "WhatsApp commerce", h1: "Sell inside WhatsApp, <em>from catalogue to payment.</em>",
    lede: "Customers message your shop, browse your catalogue, order in a few taps and pay with a link in the same chat.",
    ctas: [["Open your shop", "/"]], photo: ["market-traders", "Two traders exchanging produce at an outdoor market"],
    body: `<h2>One sale on OAK</h2><ol class="steps"><li><b>A customer says hello.</b> Your catalogue arrives in the chat they already use.</li><li><b>They order in a few taps.</b> The order is added up for them, with a payment link in the same conversation.</li>
<li><b>The money waits safely.</b> Payment is held until the order arrives.</li><li><b>Delivered. Paid. Back next month.</b> The rider confirms with the customer's PIN; the shop gets paid.</li></ol>
<div class="order"><span>ORDER #1042</span><span>₦18,500</span><span>HELD</span></div><p class="small">An example order. Use OAK's number or your own WhatsApp Business number. OAK works in WhatsApp; WhatsApp is a trademark of its owner.</p>` },
  { slug: "storefronts", title: "Create an online store for your business · OAK", description: "A web storefront under your name: products, cart, secure payment, order tracking and WhatsApp help.",
    eyebrow: "Your own storefront", h1: "A shop with <em>your name</em> on the door.",
    lede: "Publish a web storefront for your business: products, cart, secure payment and order tracking, with help on WhatsApp one tap away.",
    ctas: [["Open your shop", "/"]], photo: ["ankara-textiles", "Stacks of colourful African fabrics at a market"],
    body: `<h2>What your storefront includes</h2><div class="grid"><div class="card"><h3>Your products</h3><p>Photos, prices and stock from your OAK catalogue.</p></div><div class="card"><h3>Cart and secure payment</h3><p>Payments processed by Flutterwave and held until delivery.</p></div>
<div class="card"><h3>Order tracking</h3><p>Customers follow their order with a tracking link.</p></div><div class="card"><h3>Templates</h3><p>Choose a template and make it yours.</p></div></div>` },
  { slug: "shopping", title: "Shop local businesses safely · OAK", description: "Order from verified local shops in the chat or online. Your money is held until your order arrives.",
    eyebrow: "For shoppers", h1: "Shop now. <em>Pay safely.</em>",
    lede: "Order from verified shops in the chat or on their storefront. Your payment is held until your order is delivered.",
    ctas: [["Find shops near you", "/discover"]], photo: ["boutique-customer", "A florist smiling at a customer in her shop"],
    body: `<h2>Why it's safe</h2><div class="grid"><div class="card"><h3>Money held until delivery</h3><p>Your payment waits until your order arrives.</p></div><div class="card"><h3>A PIN at the door</h3><p>The rider confirms handover with your PIN.</p></div>
<div class="card"><h3>Verified shops</h3><p>Every shop on OAK is checked before it goes live.</p></div><div class="card"><h3>Shops near you</h3><p>OAK Discover finds shops that deliver to you. Your location is used only for the search, never stored.</p></div></div>` },
  { slug: "faq", title: "OAK FAQ: payments, delivery, storefronts", description: "Straight answers on payments, held funds, delivery PINs, storefronts and verification.",
    eyebrow: "FAQ", h1: "Questions, <em>answered.</em>", lede: "Payments, delivery, storefronts and verification.", ctas: [["Open your shop", "/"]],
    body: `<h2>Frequently asked questions</h2>${FAQ.map(([q, a]) => `<details open><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}`,
    schema: [{ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: FAQ.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) }] },
  { slug: "about", title: "About OAK: Oja, Ahia, Kasuwa", description: "Three words for market. One name. OAK brings the market's strengths into the chat apps people already use.",
    eyebrow: "About OAK", h1: "Three words for market. <em>One name.</em>", lede: "In Yoruba it's Oja. In Igbo, Ahia. In Hausa, Kasuwa. Three words for the same place: the market.",
    ctas: [["Open your shop", "/"]], photo: ["aso-oke-portrait", "A woman in Aso Oke holding a fan"],
    body: `<h2>Our story</h2><p>The market is where names are built on trust, money changes hands carefully, and a good customer comes back next month. Today the market has moved into our phones: orders arrive as chat messages and payment proof as screenshots.</p>
<p>OAK brings the market's old strengths into the chat: a catalogue in the conversation, an order added up in a few taps, payment held safely until the goods arrive, and a shop with a name of its own.</p>
<h2>What we stand for</h2><div class="grid"><div class="card"><h3>Trust first</h3><p>Held payments, verified shops, provable delivery.</p></div><div class="card"><h3>Meet people where they are</h3><p>In the chat, on their phone.</p></div><div class="card"><h3>The merchant's name first</h3><p>OAK powers the shop; it never replaces it.</p></div></div>` },
];
for (const p of PAGES) { fs.mkdirSync(path.join(PUB, p.slug), { recursive: true }); fs.writeFileSync(path.join(PUB, p.slug, "index.html"), page(p)); }
const urls = ["", "discover", ...PAGES.map((p) => p.slug)];
fs.writeFileSync(path.join(PUB, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${SITE}/${u}</loc><lastmod>${TODAY}</lastmod></url>`).join("\n")}\n</urlset>\n`);
fs.writeFileSync(path.join(PUB, "robots.txt"), `User-agent: *\nAllow: /\n${["/portal", "/tenant-portal", "/platform-admin", "/admin", "/dashboard", "/driver", "/deliver/", "/track/", "/evidence/", "/sla-extension/", "/store-preview/", "/api/", "/onboarding", "/setup"].map((d) => `Disallow: ${d}`).join("\n")}\n\nSitemap: ${SITE}/sitemap.xml\n`);

// homepage head + static fallback text in #root (hidden for JavaScript users; React replaces it)
const idxPath = path.join(ROOT, "client", "index.html");
let idx = fs.readFileSync(idxPath, "utf8");
const T = "OAK — Social commerce for African businesses";
const D = "Sell where your customers already are: WhatsApp and Telegram today, more platforms to come, plus a storefront website of your own. Payment held until delivery.";
const head = `<!-- seo:start -->
    <link rel="canonical" href="${SITE}/" />
    <meta property="og:type" content="website" /><meta property="og:site_name" content="OAK" /><meta property="og:url" content="${SITE}/" />
    <meta property="og:title" content="${esc(T)}" /><meta property="og:description" content="${esc(D)}" />
    <meta property="og:image" content="${SITE}/og/oak-og.png" /><meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <script type="application/ld+json">${JSON.stringify([ORG, { "@context": "https://schema.org", "@type": "WebSite", name: "OAK", url: SITE + "/" }])}</script>
    <script id="oak-js">document.documentElement.classList.add("js")</script><style>.js #root>main{display:none}</style>
    <!-- seo:end -->`;
idx = idx.replace(/<title>[^<]*<\/title>/, `<title>${esc(T)}</title>`).replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${esc(D)}" />`);
idx = idx.includes("<!-- seo:start -->") ? idx.replace(/<!-- seo:start -->[\s\S]*?<!-- seo:end -->/, head) : idx.replace("</head>", `    ${head}\n  </head>`);
const fallback = `<div id="root"><main style="font-family:Georgia,serif;max-width:760px;margin:0 auto;padding:32px 20px;color:#1F3A2D">
      <h1>African commerce has deep roots. Now it has a home.</h1>
      <p>OAK puts your whole sale inside the chat: your catalogue, the order, a payment link, and money held safely until the order arrives. Every shop is verified and can publish its own storefront.</p>
      <p><a href="/merchants">For merchants</a> · <a href="/social-commerce">Sell on social</a> · <a href="/whatsapp">WhatsApp commerce</a> · <a href="/storefronts">Storefronts</a> · <a href="/shopping">For shoppers</a> · <a href="/faq">FAQ</a> · <a href="/about">About OAK</a></p>
    </main></div>`;
idx = idx.replace(/<div id="root">[\s\S]*?<\/div>(?=\s*<script type="module")/, fallback);
fs.writeFileSync(idxPath, idx);
console.log(`OAK public pages: ${PAGES.length}, sitemap (${urls.length}), robots.txt, index.html head; site ${SITE}`);
