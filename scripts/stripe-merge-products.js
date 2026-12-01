"use strict";

/**
 * One-time clean-up: older versions created one Stripe product per plan (and per server database), so the Stripe
 * product catalog shows "DB Backup & Restore — Premium" several times. This moves everything onto ONE product:
 *
 *   1. picks the app product (the same one the server uses: tagged app=db-backup-restore, else the oldest old one)
 *   2. moves active subscriptions on the old products to the same-priced price on that product
 *      (same amount and period, no proration — customers are charged exactly as before)
 *   3. points this database's plans at the app product's prices
 *   4. archives the old products and their prices (archived, not deleted — Stripe keeps their history)
 *
 * Only products this app created (metadata plan_id / app) are touched; your other Stripe products are ignored.
 *
 *   node --env-file=.env scripts/stripe-merge-products.js           → shows what would change (nothing is changed)
 *   node --env-file=.env scripts/stripe-merge-products.js --apply   → does it
 */

const { pool } = require("../src/db");
const catalog = require("../src/services/stripe-catalog.service");
const { isConfigured, stripeRequest } = require("../src/services/stripe.client");

const APPLY = process.argv.includes("--apply");
const idOf = (value) => (typeof value === "string" ? value : value?.id ?? null);
const say = (text) => console.log(`${APPLY ? "" : "[dry run] "}${text}`);

const matchingPrice = (prices, old) =>
  prices.find(
    (price) =>
      price.metadata?.plan_id === old.metadata?.plan_id &&
      price.unit_amount === old.unit_amount &&
      price.currency === old.currency &&
      price.recurring?.interval === old.recurring?.interval &&
      (price.recurring?.interval_count || 1) === (old.recurring?.interval_count || 1)
  );

(async () => {
  if (!isConfigured()) throw new Error("STRIPE_SECRET_KEY is not set.");
  const products = (await catalog.listAll("/products", { active: true })).sort((a, b) => a.created - b.created);
  const ours = products.filter((product) => product.metadata?.app === catalog.APP_TAG || product.metadata?.plan_id);
  if (ours.length === 0) return say("No products of this app in Stripe yet — nothing to do.");

  // Same choice as the server: the tagged product, else the oldest old per-plan product.
  const target = ours.find((product) => product.metadata?.app === catalog.APP_TAG) || ours[0];
  say(`App product: ${target.id} (${target.name}) → will be named "DB Backup & Restore"`);
  if (APPLY) await catalog.catalogProduct();
  const others = ours.filter((product) => product.id !== target.id);
  if (others.length === 0) say("Only one product — the catalog is already clean.");

  const targetPrices = await catalog.listAll("/prices", { product: target.id });
  const subscriptions = await catalog.listAll("/subscriptions", { status: "all" });

  for (const product of others) {
    say(`\nOld product ${product.id} (${product.name})`);
    const prices = await catalog.listAll("/prices", { product: product.id });
    for (const old of prices) {
      let replacement = matchingPrice(targetPrices, old);
      if (!replacement) {
        say(`  create price on ${target.id}: ${old.currency.toUpperCase()} ${old.unit_amount / 100} / ${old.recurring?.interval}`);
        if (APPLY) {
          replacement = await stripeRequest("POST", "/prices", {
            product: target.id,
            currency: old.currency,
            unit_amount: old.unit_amount,
            recurring: { interval: old.recurring.interval, interval_count: old.recurring.interval_count || 1 },
            nickname: old.nickname || undefined,
            metadata: { plan_id: old.metadata?.plan_id || "" },
          });
          targetPrices.push(replacement);
        }
      } else if (!replacement.active) {
        say(`  unarchive price ${replacement.id}`);
        if (APPLY) await stripeRequest("POST", `/prices/${replacement.id}`, { active: true });
      }

      for (const sub of subscriptions.filter((s) => !["canceled", "incomplete_expired"].includes(s.status))) {
        for (const item of sub.items.data.filter((i) => i.price.id === old.id)) {
          say(`  move subscription ${sub.id} (${sub.status}) from ${old.id} → ${replacement?.id || "(new price)"} — same amount, no proration`);
          if (APPLY) {
            await stripeRequest("POST", `/subscriptions/${sub.id}`, {
              items: [{ id: item.id, price: replacement.id }],
              proration_behavior: "none",
            });
          }
        }
      }
    }

    say(`  archive product ${product.id} and its ${prices.filter((p) => p.active).length} active price(s)`);
    if (APPLY) {
      if (idOf(product.default_price)) await stripeRequest("POST", `/products/${product.id}`, { default_price: "" });
      for (const price of prices.filter((p) => p.active)) await stripeRequest("POST", `/prices/${price.id}`, { active: false });
      await stripeRequest("POST", `/products/${product.id}`, { active: false });
    }
  }

  const stale = await pool.query(`SELECT name, stripe_price_id FROM subscription_plans WHERE stripe_product_id IS NOT NULL AND stripe_product_id <> $1`, [target.id]);
  for (const plan of stale.rows) say(`\nPlan "${plan.name}" in this database → moves to a price on ${target.id}`);
  if (APPLY) await catalog.syncCatalog();

  say(APPLY ? "\nDone. Stripe → Product catalog now has one \"DB Backup & Restore\" product." : "\nNothing was changed. Run again with --apply to do it.");
})()
  .catch((error) => {
    console.error(`Failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
