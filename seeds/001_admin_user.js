"use strict";

const crypto = require("node:crypto");

const { hashPassword } = require("../src/services/password.service");
const { validateRegister } = require("../src/validation");

const generatePassword = () => `${crypto.randomBytes(12).toString("base64url")}9a`;

module.exports = {
  name: "Admin user",
  async run(client, log) {
    const generated = !process.env.SEED_ADMIN_PASSWORD;
    const input = validateRegister({
      name: process.env.SEED_ADMIN_NAME || "Admin",
      email: process.env.SEED_ADMIN_EMAIL || "admin@example.com",
      password: process.env.SEED_ADMIN_PASSWORD || generatePassword(),
    });

    const existing = await client.query(`SELECT id, role, approval_status FROM users WHERE lower(email) = lower($1)`, [
      input.email,
    ]);
    const row = existing.rows[0];
    if (row) {
      if (row.role === "admin" && row.approval_status === "APPROVED") {
        log(`admin ${input.email} already exists — left unchanged`);
        return;
      }
      await client.query(`UPDATE users SET role = 'admin', approval_status = 'APPROVED', reviewed_at = now() WHERE id = $1`, [row.id]);
      log(`existing user ${input.email} promoted to admin (password unchanged)`);
      return;
    }

    await client.query(
      `INSERT INTO users (id, name, email, password_hash, role, approval_status, reviewed_at)
       VALUES ($1, $2, $3, $4, 'admin', 'APPROVED', now())`,
      [crypto.randomUUID(), input.name, input.email, await hashPassword(input.password)]
    );
    log(`created admin ${input.email}`);
    if (generated) {
      log(`generated password (shown only once — sign in and keep it safe): ${input.password}`);
    }
  },
};
