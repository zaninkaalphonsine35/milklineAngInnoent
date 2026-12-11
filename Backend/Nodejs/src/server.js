const express = require("express");
const mysql = require("mysql2/promise");
const dotenv = require("dotenv");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const cookie = require("cookie");
const path = require("path");

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const app = express();
const port = process.env.PORT || 7000;
const cookieName = "mcc_session";
const sessionDuration = 8 * 60 * 60;
const dbName = process.env.DB_NAME || "mcc";
const dbPort = Number(process.env.DB_PORT || 3306);
const administratorName = "MUKANIYOSENGA Donathile";
let pool;
let databaseReady;

async function ensureDatabaseAndSchema() {
  const connectionConfig = {
    host: process.env.DB_HOST || "localhost",
    port: dbPort,
    user: process.env.DB_USERNAME || "root",
    password: process.env.DB_PASSWORD || "",
    waitForConnections: true,
    connectionLimit: 1,
    dateStrings: true,
  };
  if (process.env.VERCEL === "1") {
    connectionConfig.database = dbName;
  }
  const connection = await mysql.createConnection(connectionConfig);

  try {
    if (process.env.VERCEL !== "1") {
      const safeDbName = dbName.replace(/`/g, "``");
      await connection.query(`CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await connection.changeUser({ database: dbName });
    }

    const [tableRows] = await connection.query("SHOW TABLES");
    const existingTables = new Set(tableRows.map((row) => Object.values(row)[0]));

    const schemaDefinitions = [
      {
        name: "users",
        sql: `
          CREATE TABLE IF NOT EXISTS users (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            name VARCHAR(120) NOT NULL,
            email VARCHAR(190) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(20) NOT NULL DEFAULT 'farmer',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_users_email (email)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `,
      },
      {
        name: "farmers",
        sql: `
          CREATE TABLE IF NOT EXISTS farmers (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            user_id INT UNSIGNED NULL,
            name VARCHAR(120) NOT NULL,
            phone VARCHAR(40) NOT NULL,
            address VARCHAR(255) NOT NULL,
            registration_date DATE NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_farmers_name (name),
            UNIQUE KEY uq_farmers_user_id (user_id),
            CONSTRAINT fk_farmers_user FOREIGN KEY (user_id) REFERENCES users (id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `,
      },
      {
        name: "milk_collections",
        sql: `
          CREATE TABLE IF NOT EXISTS milk_collections (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            farmer_id INT UNSIGNED NOT NULL,
            liters DECIMAL(10, 2) UNSIGNED NOT NULL,
            market_liters DECIMAL(10, 2) UNSIGNED NOT NULL DEFAULT 0,
            price_per_liter SMALLINT UNSIGNED NOT NULL DEFAULT 390,
            payment DECIMAL(12, 2) UNSIGNED NOT NULL,
            collected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_by INT UNSIGNED NOT NULL,
            PRIMARY KEY (id),
            KEY idx_collections_collected_at (collected_at),
            KEY idx_collections_farmer (farmer_id),
            CONSTRAINT fk_collections_farmer FOREIGN KEY (farmer_id) REFERENCES farmers (id),
            CONSTRAINT fk_collections_user FOREIGN KEY (created_by) REFERENCES users (id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `,
      },
      {
        name: "farmer_monthly_payments",
        sql: `
          CREATE TABLE IF NOT EXISTS farmer_monthly_payments (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            farmer_id INT UNSIGNED NOT NULL,
            payment_month DATE NOT NULL,
            liters DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0,
            amount DECIMAL(14, 2) UNSIGNED NOT NULL DEFAULT 0,
            status ENUM('Pending', 'Paid') NOT NULL DEFAULT 'Pending',
            paid_at TIMESTAMP NULL DEFAULT NULL,
            paid_by INT UNSIGNED NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_farmer_monthly_payment (farmer_id, payment_month),
            CONSTRAINT fk_monthly_payment_farmer FOREIGN KEY (farmer_id) REFERENCES farmers (id),
            CONSTRAINT fk_monthly_payment_user FOREIGN KEY (paid_by) REFERENCES users (id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `,
      },
      {
        name: "audit_logs",
        sql: `
          CREATE TABLE IF NOT EXISTS audit_logs (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            actor_user_id INT UNSIGNED NULL,
            actor_name VARCHAR(120) NOT NULL,
            action VARCHAR(20) NOT NULL,
            table_name VARCHAR(64) NOT NULL,
            record_id VARCHAR(64) NOT NULL,
            old_values JSON NULL,
            new_values JSON NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_audit_logs_created_at (created_at),
            KEY idx_audit_logs_actor (actor_user_id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `,
      },
    ];

    for (const table of schemaDefinitions) {
      if (existingTables.has(table.name)) continue;
      await connection.query(table.sql);
    }
  } finally {
    await connection.end();
  }
}

pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: dbPort,
    user: process.env.DB_USERNAME || "root",
    password: process.env.DB_PASSWORD || "",
});

app.use(cors({
  origin: process.env.FRONTEND_ORIGIN || "http://localhost:5173",
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));
app.use(express.json({ limit: "20kb" }));
app.use("/api", async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    return next();
  } catch (error) {
    console.error("API database initialization failed:", error.message);
    return res.status(503).json({
      message: process.env.VERCEL === "1"
        ? "The cloud API database is not configured or available. Check the Vercel environment variables."
        : "The database is unavailable. Check the local MySQL service and configuration.",
    });
  }
});

function setSessionCookie(res, token) {
  res.setHeader("Set-Cookie", cookie.serialize(cookieName, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: sessionDuration,
    path: "/api",
  }));
}

function requireAuth(req, res, next) {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: "The server session secret is not configured." });
  }

  const token = cookie.parse(req.headers.cookie || "")[cookieName];
  if (!token) return res.status(401).json({ message: "Please sign in to continue." });

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ message: "Your session has expired. Please sign in again." });
  }
}

function issueSession(user, res) {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: "The server session secret is not configured." });
  }

  const token = jwt.sign({ sub: user.id, email: user.email, name: user.name, farmerId: user.farmerId, role: user.role }, process.env.JWT_SECRET, {
    expiresIn: sessionDuration,
  });
  setSessionCookie(res, token);
  return res.json({ user: { id: user.id, name: user.name, email: user.email, farmerId: user.farmerId, role: user.role } });
}

function requireFarmerAuth(req, res, next) {
  return requireAuth(req, res, async () => {
    if (req.user.role !== "farmer") {
      return res.status(403).json({ message: "This route is only available to farmer accounts." });
    }

    try {
      const [accounts] = await pool.execute(
        `SELECT u.name, f.id AS farmerId
         FROM users u
         INNER JOIN farmers f ON f.user_id = u.id
         WHERE u.id = ? AND u.role = 'farmer'
         LIMIT 1`,
        [req.user.sub],
      );
      if (!accounts[0]) {
        return res.status(401).json({ message: "This farmer account is no longer active. Please sign in again." });
      }
      req.user.name = accounts[0].name;
      req.user.farmerId = accounts[0].farmerId;
      return next();
    } catch (error) {
      console.error("Farmer authorization failed:", error.message);
      return res.status(503).json({ message: "Farmer access could not be verified." });
    }
  });
}

function requireCollectionWriteAuth(req, res, next) {
  return requireAuth(req, res, () => {
    if (req.user.role === "admin") {
      return requireAdminAuth(req, res, next);
    }
    if (req.user.role === "farmer") {
      return requireFarmerAuth(req, res, () => {
        req.body.farmerId = req.user.farmerId;
        return next();
      });
    }
    return res.status(403).json({ message: "A farmer or administrator account is required." });
  });
}

function isConfiguredAdministrator(user) {
  const configuredEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return Boolean(configuredEmail && user
    && user.role === "admin"
    && user.name === administratorName
    && String(user.email).toLowerCase() === configuredEmail);
}

function requireAdminAuth(req, res, next) {
  return requireAuth(req, res, async () => {
    try {
      const [users] = await pool.execute("SELECT name, email, role FROM users WHERE id = ? LIMIT 1", [req.user.sub]);
      if (!isConfiguredAdministrator(users[0])) {
        return res.status(403).json({ message: "Administrator access is required." });
      }
      req.user.name = users[0].name;
      return next();
    } catch (error) {
      console.error("Admin authorization failed:", error.message);
      return res.status(503).json({ message: "Administrator access could not be verified." });
    }
  });
}

function getMonthWindow(value) {
  const month = value || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  const [year, monthNumber] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, monthNumber, 1));
  return {
    month,
    start: `${month}-01`,
    end: `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-01`,
  };
}

async function insertAuditRecord(connection, req, action, tableName, recordId, oldValues, newValues) {
  await connection.execute(
    `INSERT INTO audit_logs
      (actor_user_id, actor_name, action, table_name, record_id, old_values, new_values)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      req.user.sub,
      req.user.name || req.user.email,
      action,
      tableName,
      String(recordId),
      oldValues === null ? null : JSON.stringify(oldValues),
      newValues === null ? null : JSON.stringify(newValues),
    ],
  );
}

async function auditedMutation(req, action, tableName, recordId, oldValues, newValues, mutate) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await mutate(connection);
    const auditRecordId = typeof recordId === "function" ? recordId(result) : recordId;
    await insertAuditRecord(connection, req, action, tableName, auditRecordId, oldValues, newValues);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ status: "ok" });
  } catch {
    return res.status(503).json({ message: "Database is unavailable." });
  }
});

app.get("/api/auth/session", requireAuth, async (req, res) => {
  try {
    const [users] = await pool.execute(
      "SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1",
      [req.user.sub],
    );
    if (!users[0]) return res.status(401).json({ message: "Your session is no longer valid. Please sign in again." });
    if (!["admin", "farmer"].includes(users[0].role)
      || (users[0].role === "admin" && !isConfiguredAdministrator(users[0]))) {
      return res.status(403).json({ message: "This account does not have system access." });
    }
    const [farmers] = await pool.execute("SELECT id FROM farmers WHERE user_id = ? LIMIT 1", [users[0].id]);
    return res.json({
      user: {
        ...users[0],
        farmerId: farmers[0]?.id || null,
      },
    });
  } catch (error) {
    console.error("Session validation failed:", error.message);
    return res.status(500).json({ message: "Unable to validate your session." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: "The server session secret is not configured." });
  }

  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  if (!email || !password) return res.status(400).json({ message: "Enter your email and password." });

  try {
    const [users] = await pool.execute(
      `SELECT u.id, u.name, u.email, u.password_hash, u.role, f.id AS farmerId
       FROM users u
       LEFT JOIN farmers f ON f.user_id = u.id
       WHERE u.email = ? LIMIT 1`,
      [email],
    );
    const user = users[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ message: "Email or password is incorrect." });
    }
    if (!["admin", "farmer"].includes(user.role)
      || (user.role === "admin" && !isConfiguredAdministrator(user))) {
      return res.status(403).json({ message: "This account does not have system access." });
    }
    if (req.body.adminOnly === true && user.role !== "admin") {
      return res.status(403).json({ message: "Administrator sign-in is required for system management." });
    }
    if (user.role === "farmer" && !user.farmerId) {
      return res.status(403).json({ message: "This account is not linked to a farmer profile. Ask the administrator to link a farmer account." });
    }
    return issueSession(user, res);
  } catch (error) {
    console.error("Sign in failed:", error.message);
    return res.status(500).json({ message: "Unable to sign in right now." });
  }
});

app.post("/api/auth/register", async (req, res) => {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: "The server session secret is not configured." });
  }
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const phone = String(req.body.phone || "").trim();
  const address = String(req.body.address || "").trim();
  const configuredAdminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (name.length < 2 || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || email.length > 190 || password.length < 8 || password.length > 72
    || !phone || phone.length > 40 || !address || address.length > 255) {
    return res.status(400).json({ message: "Enter a valid name, email, password (8-72 characters), phone, and address." });
  }
  if (email === configuredAdminEmail) {
    return res.status(409).json({ message: "That email is reserved for the system administrator." });
  }

  const connection = await pool.getConnection();
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    await connection.beginTransaction();
    const [userResult] = await connection.execute(
      "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'farmer')",
      [name, email, passwordHash],
    );
    const [farmerResult] = await connection.execute(
      `INSERT INTO farmers (user_id, name, phone, address, registration_date)
       VALUES (?, ?, ?, ?, CURRENT_DATE())`,
      [userResult.insertId, name, phone, address],
    );
    await connection.commit();
    return issueSession({
      id: userResult.insertId,
      farmerId: farmerResult.insertId,
      name,
      email,
      role: "farmer",
    }, res);
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "An account with that email already exists." });
    }
    console.error("Account registration failed:", error.message);
    return res.status(500).json({ message: "Unable to create your account." });
  } finally {
    connection.release();
  }
});

app.post("/api/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", cookie.serialize(cookieName, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: "/api",
  }));
  return res.status(204).end();
});

app.get("/api/farmers", requireFarmerAuth, async (req, res) => {
  try {
    const [farmers] = await pool.execute(
      "SELECT id, name, phone, address, registration_date AS registrationDate FROM farmers WHERE id = ?",
      [req.user.farmerId],
    );
    return res.json(farmers);
  } catch (error) {
    console.error("Farmer lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load farmer records." });
  }
});

app.get("/api/collections", requireFarmerAuth, async (req, res) => {
  try {
    const [records] = await pool.execute(
      `SELECT c.id, c.farmer_id AS farmerId, f.name AS farmerName, c.liters,
        c.market_liters AS marketLiters,
        c.price_per_liter AS pricePerLiter, c.payment, c.collected_at AS collectedAt
       FROM milk_collections c
       INNER JOIN farmers f ON f.id = c.farmer_id
      WHERE c.farmer_id = ?
      ORDER BY c.collected_at DESC`,
          [req.user.farmerId],
    );
    return res.json(records);
  } catch (error) {
    console.error("Collection lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load collection records." });
  }
});

app.post("/api/collections", requireCollectionWriteAuth, async (req, res) => {
  const farmerId = Number(req.body.farmerId);
  const liters = Number(req.body.liters);
  const marketLiters = Number(req.body.marketLiters || 0);
  const deliveryDate = String(req.body.deliveryDate || "");
  const parsedDeliveryDate = new Date(`${deliveryDate}T00:00:00Z`);
  if (!Number.isSafeInteger(farmerId) || farmerId < 1) {
    return res.status(400).json({ message: "Choose a valid farmer." });
  }
  if (!Number.isFinite(liters) || liters <= 0 || liters > 10000) {
    return res.status(400).json({ message: "Enter a valid volume up to 10,000 liters." });
  }
  if (!Number.isFinite(marketLiters) || marketLiters < 0 || marketLiters > liters) {
    return res.status(400).json({ message: "Market liters must be zero or less than the delivered volume." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)
    || Number.isNaN(parsedDeliveryDate.getTime())
    || parsedDeliveryDate.toISOString().slice(0, 10) !== deliveryDate
    || deliveryDate > new Date().toISOString().slice(0, 10)) {
    return res.status(400).json({ message: "Choose a valid delivery date that is not in the future." });
  }

  const roundedLiters = Math.round(liters * 100) / 100;
  const pricePerLiter = 390;
  const payment = Math.round(roundedLiters * pricePerLiter * 100) / 100;

  try {
    const result = await auditedMutation(
      req,
      "create",
      "milk_collections",
      (inserted) => inserted.insertId,
      null,
      { farmerId, liters: roundedLiters, marketLiters: Math.round(marketLiters * 100) / 100, pricePerLiter, payment, deliveryDate },
      async (connection) => {
        const [inserted] = await connection.execute(
          `INSERT INTO milk_collections (farmer_id, liters, market_liters, price_per_liter, payment, collected_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [farmerId, roundedLiters, Math.round(marketLiters * 100) / 100, pricePerLiter, payment, `${deliveryDate} 12:00:00`, req.user.sub],
        );
        await syncMonthlyPayment(connection, farmerId, `${deliveryDate.slice(0, 7)}-01`);
        return inserted;
      },
    );
    return res.status(201).json({
      id: result.insertId,
      farmerId,
      liters: roundedLiters,
      marketLiters: Math.round(marketLiters * 100) / 100,
      collectedAt: `${deliveryDate} 12:00:00`,
      pricePerLiter,
      payment,
    });
  } catch (error) {
    if (error.code === "ER_NO_REFERENCED_ROW_2") {
      return res.status(400).json({ message: "That farmer could not be found." });
    }
    console.error("Collection creation failed:", error.message);
    return res.status(500).json({ message: "Unable to save this collection." });
  }
});

app.put("/api/collections/:collectionId", requireAdminAuth, async (req, res) => {
    const collectionId = Number(req.params.collectionId);
    const liters = Number(req.body.liters);
    const marketLiters = Number(req.body.marketLiters || 0);
    const deliveryDate = String(req.body.deliveryDate || "");
    if (!Number.isSafeInteger(collectionId) || collectionId < 1
      || !Number.isFinite(liters) || liters <= 0 || liters > 10000
      || !Number.isFinite(marketLiters) || marketLiters < 0 || marketLiters > liters
      || !isValidDate(deliveryDate) || deliveryDate > new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({ message: "Enter a valid delivery date and milk volume." });
    }
    const roundedLiters = Math.round(liters * 100) / 100;
    const roundedMarketLiters = Math.round(marketLiters * 100) / 100;
    const payment = Math.round(roundedLiters * 390 * 100) / 100;

    try {
      const [rows] = await pool.execute(
        `SELECT id, farmer_id AS farmerId, liters, market_liters AS marketLiters,
          price_per_liter AS pricePerLiter, payment, collected_at AS collectedAt
         FROM milk_collections WHERE id = ? LIMIT 1`,
        [collectionId],
      );
      const existing = rows[0];
      if (!existing) return res.status(404).json({ message: "Delivery record not found." });
      const updated = {
        ...existing,
        liters: roundedLiters,
        marketLiters: roundedMarketLiters,
        pricePerLiter: 390,
        payment,
        collectedAt: `${deliveryDate} 12:00:00`,
      };
      await auditedMutation(req, "update", "milk_collections", collectionId, existing, updated, async (connection) => {
        const [updatedResult] = await connection.execute(
          `UPDATE milk_collections SET liters = ?, market_liters = ?, price_per_liter = ?,
            payment = ?, collected_at = ? WHERE id = ?`,
            [roundedLiters, roundedMarketLiters, 390, payment, updated.collectedAt, collectionId],
        );
        if (!updatedResult.affectedRows) {
          const error = new Error("Delivery record not found.");
          error.code = "DELIVERY_NOT_FOUND";
          throw error;
        }
        await syncMonthlyPayment(connection, existing.farmerId, `${String(existing.collectedAt).slice(0, 7)}-01`);
        await syncMonthlyPayment(connection, existing.farmerId, `${deliveryDate.slice(0, 7)}-01`);
      });
      return res.json(updated);
    } catch (error) {
      if (error.code === "DELIVERY_NOT_FOUND") return res.status(404).json({ message: error.message });
      console.error("Administrator delivery update failed:", error.message);
      return res.status(500).json({ message: "Unable to update this delivery." });
    }
});

app.delete("/api/collections/:collectionId", requireAdminAuth, async (req, res) => {
    const collectionId = Number(req.params.collectionId);
    if (!Number.isSafeInteger(collectionId) || collectionId < 1) {
      return res.status(400).json({ message: "Choose a valid delivery record." });
    }
    try {
      const [rows] = await pool.execute(
        `SELECT id, farmer_id AS farmerId, liters, market_liters AS marketLiters,
          price_per_liter AS pricePerLiter, payment, collected_at AS collectedAt
         FROM milk_collections WHERE id = ? LIMIT 1`,
        [collectionId],
      );
      const existing = rows[0];
      if (!existing) return res.status(404).json({ message: "Delivery record not found." });
      await auditedMutation(req, "delete", "milk_collections", collectionId, existing, null, async (connection) => {
        const [deletedResult] = await connection.execute(
          "DELETE FROM milk_collections WHERE id = ?",
          [collectionId],
        );
        if (!deletedResult.affectedRows) {
          const error = new Error("Delivery record not found.");
          error.code = "DELIVERY_NOT_FOUND";
          throw error;
        }
        await syncMonthlyPayment(connection, existing.farmerId, `${String(existing.collectedAt).slice(0, 7)}-01`);
      });
      return res.status(204).end();
    } catch (error) {
      if (error.code === "DELIVERY_NOT_FOUND") return res.status(404).json({ message: error.message });
      console.error("Administrator delivery deletion failed:", error.message);
      return res.status(500).json({ message: "Unable to delete this delivery." });
    }
});

app.get("/api/farmer/dashboard", requireFarmerAuth, async (req, res) => {
  try {
    const [[summary]] = await pool.execute(
      `SELECT f.name AS farmerName,
        COALESCE(all_time.total_liters, 0) AS totalLitersDelivered,
        COALESCE(today.daily_liters, 0) AS dailyMilkCollection,
        COALESCE(week.weekly_liters, 0) AS weeklyMilkCollection,
        COALESCE(monthly.monthly_liters, 0) AS monthlyMilkCollection,
        COALESCE(all_time.market_liters, 0) AS milkReachedMarket,
        390 AS pricePerLiter,
        COALESCE(all_time.total_payment, 0) AS totalAmountEarned,
        COALESCE(monthly.monthly_payment, 0) AS monthlyPayment,
        COALESCE(monthly_status.status, 'Pending') AS paymentStatus
       FROM farmers f
       LEFT JOIN (
         SELECT farmer_id, SUM(liters) AS total_liters, SUM(market_liters) AS market_liters,
           SUM(payment) AS total_payment
         FROM milk_collections WHERE farmer_id = ? GROUP BY farmer_id
       ) all_time ON all_time.farmer_id = f.id
       LEFT JOIN (
         SELECT farmer_id, SUM(liters) AS daily_liters
         FROM milk_collections
         WHERE farmer_id = ? AND collected_at >= CURRENT_DATE()
           AND collected_at < CURRENT_DATE() + INTERVAL 1 DAY
         GROUP BY farmer_id
       ) today ON today.farmer_id = f.id
       LEFT JOIN (
         SELECT farmer_id, SUM(liters) AS weekly_liters
         FROM milk_collections
         WHERE farmer_id = ? AND YEARWEEK(collected_at, 1) = YEARWEEK(CURRENT_DATE(), 1)
         GROUP BY farmer_id
       ) week ON week.farmer_id = f.id
       LEFT JOIN (
         SELECT farmer_id, SUM(liters) AS monthly_liters, SUM(payment) AS monthly_payment
         FROM milk_collections
         WHERE farmer_id = ?
           AND collected_at >= DATE_FORMAT(CURRENT_DATE(), '%Y-%m-01')
           AND collected_at < DATE_FORMAT(CURRENT_DATE() + INTERVAL 1 MONTH, '%Y-%m-01')
         GROUP BY farmer_id
       ) monthly ON monthly.farmer_id = f.id
       LEFT JOIN farmer_monthly_payments monthly_status
         ON monthly_status.farmer_id = f.id
           AND monthly_status.payment_month = DATE_FORMAT(CURRENT_DATE(), '%Y-%m-01')
       WHERE f.id = ?`,
      [req.user.farmerId, req.user.farmerId, req.user.farmerId, req.user.farmerId, req.user.farmerId],
    );
    if (!summary) return res.status(404).json({ message: "Farmer profile not found." });
    const [recentCollections] = await pool.execute(
      `SELECT c.id, c.liters, c.market_liters AS marketLiters,
        c.price_per_liter AS pricePerLiter, c.payment, c.collected_at AS collectedAt
       FROM milk_collections c
       WHERE c.farmer_id = ?
      ORDER BY c.collected_at DESC LIMIT 100`,
      [req.user.farmerId],
    );
    return res.json({ ...summary, recentCollections });
  } catch (error) {
    console.error("Dashboard lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load dashboard information." });
  }
});

app.get("/api/admin/dashboard", requireAdminAuth, async (req, res) => {
  const monthWindow = getMonthWindow(req.query.month);
  if (!monthWindow) return res.status(400).json({ message: "Choose a valid month in YYYY-MM format." });

  try {
    const [farmers] = await pool.execute(
      `SELECT f.id AS farmerId, f.name AS farmerName, u.email AS farmerEmail,
        COALESCE(monthly.daily_liters, 0) AS dailyLiters,
        COALESCE(monthly.monthly_liters, 0) AS monthlyLiters,
        390 AS pricePerLiter,
        CASE WHEN payment.status = 'Paid' THEN 0
          ELSE COALESCE(monthly.monthly_payment, 0) END AS amountOwed,
        COALESCE(payment.status, 'Pending') AS paymentStatus,
        payment.paid_at AS paidAt
       FROM farmers f
       LEFT JOIN users u ON u.id = f.user_id
       LEFT JOIN (
         SELECT farmer_id,
           SUM(liters) AS monthly_liters,
           SUM(payment) AS monthly_payment,
           SUM(CASE WHEN DATE(collected_at) = CURRENT_DATE() THEN liters ELSE 0 END) AS daily_liters
         FROM milk_collections
         WHERE collected_at >= ? AND collected_at < ?
         GROUP BY farmer_id
       ) monthly ON monthly.farmer_id = f.id
       LEFT JOIN farmer_monthly_payments payment
         ON payment.farmer_id = f.id AND payment.payment_month = ?
       ORDER BY f.name`,
      [monthWindow.start, monthWindow.end, monthWindow.start],
    );
    const totals = farmers.reduce((result, farmer) => ({
      dailyLiters: result.dailyLiters + Number(farmer.dailyLiters),
      monthlyLiters: result.monthlyLiters + Number(farmer.monthlyLiters),
      amountOwed: result.amountOwed + Number(farmer.amountOwed),
    }), { dailyLiters: 0, monthlyLiters: 0, amountOwed: 0 });
    return res.json({ month: monthWindow.month, farmerCount: farmers.length, ...totals, farmers });
  } catch (error) {
    console.error("Admin dashboard lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load the administrator dashboard." });
  }
});

app.get("/api/admin/users", requireAdminAuth, async (req, res) => {
  try {
    const [users] = await pool.execute(
      `SELECT u.id, u.name, u.email, u.role, u.created_at AS createdAt,
        f.phone, f.address, f.registration_date AS registrationDate
       FROM users u LEFT JOIN farmers f ON f.user_id = u.id
       ORDER BY u.id`,
    );
    return res.json(users);
  } catch (error) {
    console.error("Admin user lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load user records." });
  }
});

app.post("/api/admin/users", requireAdminAuth, async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const phone = String(req.body.phone || "").trim();
  const address = String(req.body.address || "").trim();
  const registrationDate = String(req.body.registrationDate || "");
  const configuredAdminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (name.length < 2 || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190) {
    return res.status(400).json({ message: "Enter a valid name and email address." });
  }
  if (email === configuredAdminEmail) {
    return res.status(403).json({ message: "The configured administrator email cannot be assigned to another user." });
  }
  if (password.length < 8 || password.length > 72 || !phone || phone.length > 40 || !address || address.length > 255 || !isValidDate(registrationDate)) {
    return res.status(400).json({ message: "Enter a password, phone, address, and valid registration date." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await auditedMutation(
      req,
      "create",
      "users",
      (inserted) => inserted.userId,
      null,
      { name, email, role: "farmer", phone, address, registrationDate },
      async (connection) => {
        const [userResult] = await connection.execute(
          "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'farmer')",
          [name, email, passwordHash],
        );
        const [farmerResult] = await connection.execute(
          `INSERT INTO farmers (user_id, name, phone, address, registration_date)
           VALUES (?, ?, ?, ?, ?)`,
          [userResult.insertId, name, phone, address, registrationDate],
        );
        return { userId: userResult.insertId, farmerId: farmerResult.insertId };
      },
    );
    return res.status(201).json({ id: result.userId, name, email, role: "farmer", farmerId: result.farmerId });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ message: "A user with that email already exists." });
    console.error("Admin user creation failed:", error.message);
    return res.status(500).json({ message: "Unable to create this user." });
  }
});

app.put("/api/admin/users/:userId", requireAdminAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const phone = String(req.body.phone || "").trim();
  const address = String(req.body.address || "").trim();
  const registrationDate = String(req.body.registrationDate || "");
  const configuredAdminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!Number.isSafeInteger(userId) || userId < 1 || name.length < 2 || name.length > 120
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190
    || email === configuredAdminEmail
    || (password && (password.length < 8 || password.length > 72))
    || ((phone || address || registrationDate)
      && (!phone || phone.length > 40 || !address || address.length > 255 || !isValidDate(registrationDate)))) {
    return res.status(400).json({ message: "Enter a valid user ID, name, email, and optional password." });
  }
  try {
    const [rows] = await pool.execute(
      `SELECT u.id, u.name, u.email, u.role, f.phone, f.address,
        f.registration_date AS registrationDate
       FROM users u LEFT JOIN farmers f ON f.user_id = u.id WHERE u.id = ? LIMIT 1`,
      [userId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "User not found." });
    if (existing.role === "admin") return res.status(403).json({ message: "The administrator account cannot be changed here." });
    const updated = { id: userId, name, email, role: "farmer", phone: phone || existing.phone, address: address || existing.address, registrationDate: registrationDate || existing.registrationDate };
    await auditedMutation(req, "update", "users", userId, existing, updated, async (connection) => {
      if (password) {
        const passwordHash = await bcrypt.hash(password, 12);
        await connection.execute(
          "UPDATE users SET name = ?, email = ?, password_hash = ? WHERE id = ?",
          [name, email, passwordHash, userId],
        );
      } else {
        await connection.execute("UPDATE users SET name = ?, email = ? WHERE id = ?", [name, email, userId]);
      }
      if (phone && address && registrationDate) {
        await connection.execute(
          "UPDATE farmers SET name = ?, phone = ?, address = ?, registration_date = ? WHERE user_id = ?",
          [name, phone, address, registrationDate, userId],
        );
      } else {
        await connection.execute("UPDATE farmers SET name = ? WHERE user_id = ?", [name, userId]);
      }
    });
    return res.json(updated);
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ message: "A user with that email already exists." });
    console.error("Admin user update failed:", error.message);
    return res.status(500).json({ message: "Unable to update this user." });
  }
});

app.delete("/api/admin/users/:userId", requireAdminAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ message: "Choose a valid user." });
  try {
    const [rows] = await pool.execute("SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1", [userId]);
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "User not found." });
    if (existing.role === "admin") return res.status(403).json({ message: "The administrator account cannot be deleted." });
    const [references] = await pool.execute(
      `SELECT
        (SELECT COUNT(*) FROM milk_collections WHERE created_by = ?) AS createdCollections,
        (SELECT COUNT(*) FROM farmer_monthly_payments WHERE paid_by = ?) AS paidPayments`,
      [userId, userId],
    );
    if (Number(references[0].createdCollections) || Number(references[0].paidPayments)) {
      return res.status(409).json({ message: "This account is referenced by collection or payment records. Delete those records first." });
    }
    await auditedMutation(req, "delete", "users", userId, existing, null, async (connection) => {
      const [farmerRows] = await connection.execute(
        "SELECT id, user_id AS userId FROM farmers WHERE user_id = ? FOR UPDATE",
        [userId],
      );
      for (const farmer of farmerRows) {
        await connection.execute("UPDATE farmers SET user_id = NULL WHERE id = ?", [farmer.id]);
        await insertAuditRecord(
          connection,
          req,
          "update",
          "farmers",
          farmer.id,
          { userId },
          { userId: null },
        );
      }
      await connection.execute("DELETE FROM users WHERE id = ?", [userId]);
    });
    return res.status(204).end();
  } catch (error) {
    if (error.code === "ER_ROW_IS_REFERENCED_2") {
      return res.status(409).json({ message: "This account is referenced by other records and cannot be deleted yet." });
    }
    console.error("Admin user deletion failed:", error.message);
    return res.status(500).json({ message: "Unable to delete this user." });
  }
});

app.get("/api/admin/farmers", requireAdminAuth, async (req, res) => {
  try {
    const [farmers] = await pool.execute(
      `SELECT f.id, f.user_id AS userId, f.name, f.phone, f.address,
        f.registration_date AS registrationDate, u.email
       FROM farmers f LEFT JOIN users u ON u.id = f.user_id ORDER BY f.name`,
    );
    return res.json(farmers);
  } catch (error) {
    console.error("Admin farmer lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load farmer records." });
  }
});

app.post("/api/admin/farmers/:farmerId/account", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.params.farmerId);
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const configuredAdminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!Number.isSafeInteger(farmerId) || farmerId < 1
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190
    || password.length < 8 || password.length > 72) {
    return res.status(400).json({ message: "Enter a valid email address and a password between 8 and 72 characters." });
  }
  if (email === configuredAdminEmail) {
    return res.status(403).json({ message: "The configured administrator email cannot be assigned to a farmer." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await auditedMutation(
      req,
      "create",
      "users",
      (inserted) => inserted.userId,
      null,
      { farmerId, email, role: "farmer" },
      async (connection) => {
        const [farmers] = await connection.execute(
          "SELECT id, user_id AS userId, name FROM farmers WHERE id = ? LIMIT 1 FOR UPDATE",
          [farmerId],
        );
        const farmer = farmers[0];
        if (!farmer) {
          const error = new Error("Farmer not found.");
          error.code = "FARMER_NOT_FOUND";
          throw error;
        }
        if (farmer.userId) {
          const error = new Error("This farmer already has a linked account.");
          error.code = "FARMER_ACCOUNT_EXISTS";
          throw error;
        }

        const [userResult] = await connection.execute(
          "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'farmer')",
          [farmer.name, email, passwordHash],
        );
        await connection.execute(
          "UPDATE farmers SET user_id = ? WHERE id = ? AND user_id IS NULL",
          [userResult.insertId, farmerId],
        );
        await insertAuditRecord(
          connection,
          req,
          "update",
          "farmers",
          farmerId,
          { userId: null },
          { userId: userResult.insertId },
        );
        return { userId: userResult.insertId, farmerId, name: farmer.name };
      },
    );
    return res.status(201).json({ ...result, email, role: "farmer" });
  } catch (error) {
    if (error.code === "FARMER_NOT_FOUND") return res.status(404).json({ message: error.message });
    if (error.code === "FARMER_ACCOUNT_EXISTS") return res.status(409).json({ message: error.message });
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ message: "A user with that email already exists." });
    console.error("Farmer account creation failed:", error.message);
    return res.status(500).json({ message: "Unable to create this farmer account." });
  }
});

app.post("/api/admin/farmers", requireAdminAuth, async (req, res) => {
  const name = String(req.body.name || "").trim();
  const phone = String(req.body.phone || "").trim();
  const address = String(req.body.address || "").trim();
  const registrationDate = String(req.body.registrationDate || "");
  if (name.length < 2 || name.length > 120 || !phone || phone.length > 40
    || !address || address.length > 255 || !isValidDate(registrationDate)) {
    return res.status(400).json({ message: "Enter valid farmer details and registration date." });
  }
  try {
    const result = await auditedMutation(
      req,
      "create",
      "farmers",
      (inserted) => inserted.insertId,
      null,
      { name, phone, address, registrationDate },
      async (connection) => {
        const [inserted] = await connection.execute(
          "INSERT INTO farmers (name, phone, address, registration_date) VALUES (?, ?, ?, ?)",
          [name, phone, address, registrationDate],
        );
        return inserted;
      },
    );
    return res.status(201).json({ id: result.insertId, name, phone, address, registrationDate });
  } catch (error) {
    console.error("Admin farmer creation failed:", error.message);
    return res.status(500).json({ message: "Unable to create this farmer record." });
  }
});

app.put("/api/admin/farmers/:farmerId", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.params.farmerId);
  const name = String(req.body.name || "").trim();
  const phone = String(req.body.phone || "").trim();
  const address = String(req.body.address || "").trim();
  const registrationDate = String(req.body.registrationDate || "");
  if (!Number.isSafeInteger(farmerId) || farmerId < 1 || name.length < 2 || name.length > 120
    || !phone || phone.length > 40 || !address || address.length > 255 || !isValidDate(registrationDate)) {
    return res.status(400).json({ message: "Enter valid farmer details and registration date." });
  }
  try {
    const [rows] = await pool.execute(
      "SELECT id, user_id AS userId, name, phone, address, registration_date AS registrationDate FROM farmers WHERE id = ? LIMIT 1",
      [farmerId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Farmer not found." });
    const updated = { id: farmerId, name, phone, address, registrationDate };
    await auditedMutation(req, "update", "farmers", farmerId, existing, updated, async (connection) => {
      await connection.execute(
        "UPDATE farmers SET name = ?, phone = ?, address = ?, registration_date = ? WHERE id = ?",
        [name, phone, address, registrationDate, farmerId],
      );
      if (existing.userId) {
        const [userRows] = await connection.execute(
          "SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1 FOR UPDATE",
          [existing.userId],
        );
        if (userRows[0]) {
          await connection.execute("UPDATE users SET name = ? WHERE id = ?", [name, existing.userId]);
          await insertAuditRecord(
            connection,
            req,
            "update",
            "users",
            existing.userId,
            userRows[0],
            { ...userRows[0], name },
          );
        }
      }
    });
    return res.json(updated);
  } catch (error) {
    console.error("Admin farmer update failed:", error.message);
    return res.status(500).json({ message: "Unable to update this farmer." });
  }
});

app.delete("/api/admin/farmers/:farmerId", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.params.farmerId);
  if (!Number.isSafeInteger(farmerId) || farmerId < 1) return res.status(400).json({ message: "Choose a valid farmer." });
  try {
    const [rows] = await pool.execute(
      "SELECT id, user_id AS userId, name, phone, address, registration_date AS registrationDate FROM farmers WHERE id = ? LIMIT 1",
      [farmerId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Farmer not found." });
    if (existing.userId) return res.status(409).json({ message: "Delete the linked user account first, then retry deleting this farmer." });
    await auditedMutation(req, "delete", "farmers", farmerId, existing, null, async (connection) => {
      await connection.execute("DELETE FROM farmers WHERE id = ?", [farmerId]);
    });
    return res.status(204).end();
  } catch (error) {
    if (error.code === "ER_ROW_IS_REFERENCED_2") {
      return res.status(409).json({ message: "This farmer has linked account or delivery records and cannot be deleted." });
    }
    console.error("Admin farmer deletion failed:", error.message);
    return res.status(500).json({ message: "Unable to delete this farmer." });
  }
});

async function syncMonthlyPayment(connection, farmerId, monthStart) {
  const [totalsRows] = await connection.execute(
    `SELECT COALESCE(SUM(liters), 0) AS liters, COALESCE(SUM(payment), 0) AS amount
     FROM milk_collections
     WHERE farmer_id = ? AND collected_at >= ? AND collected_at < DATE_ADD(?, INTERVAL 1 MONTH)`,
    [farmerId, monthStart, monthStart],
  );
  const totals = totalsRows[0];
  if (Number(totals.liters) <= 0) {
    await connection.execute(
      "DELETE FROM farmer_monthly_payments WHERE farmer_id = ? AND payment_month = ?",
      [farmerId, monthStart],
    );
    return;
  }
  await connection.execute(
    `INSERT INTO farmer_monthly_payments
      (farmer_id, payment_month, liters, amount, status)
     VALUES (?, ?, ?, ?, 'Pending')
     ON DUPLICATE KEY UPDATE liters = VALUES(liters), amount = VALUES(amount),
       status = 'Pending', paid_at = NULL, paid_by = NULL`,
    [farmerId, monthStart, totals.liters, totals.amount],
  );
}

app.get("/api/admin/collections", requireAdminAuth, async (req, res) => {
  try {
    const [records] = await pool.execute(
      `SELECT c.id, c.farmer_id AS farmerId, f.name AS farmerName, c.liters,
        c.market_liters AS marketLiters, c.price_per_liter AS pricePerLiter,
        c.payment, c.collected_at AS collectedAt, c.created_by AS createdBy,
        u.name AS createdByName
       FROM milk_collections c
       INNER JOIN farmers f ON f.id = c.farmer_id
       INNER JOIN users u ON u.id = c.created_by
       ORDER BY c.collected_at DESC, c.id DESC`,
    );
    return res.json(records);
  } catch (error) {
    console.error("Admin collection lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load collection records." });
  }
});

app.put("/api/admin/collections/:collectionId", requireAdminAuth, async (req, res) => {
  const collectionId = Number(req.params.collectionId);
  const farmerId = Number(req.body.farmerId);
  const liters = Number(req.body.liters);
  const marketLiters = Number(req.body.marketLiters);
  const deliveryDate = String(req.body.deliveryDate || "");
  if (!Number.isSafeInteger(collectionId) || collectionId < 1 || !Number.isSafeInteger(farmerId) || farmerId < 1
    || !Number.isFinite(liters) || liters <= 0 || liters > 10000
    || !Number.isFinite(marketLiters) || marketLiters < 0 || marketLiters > liters
    || !isValidDate(deliveryDate) || deliveryDate > new Date().toISOString().slice(0, 10)) {
    return res.status(400).json({ message: "Enter a valid farmer, delivery date, and milk volume." });
  }
  const roundedLiters = Math.round(liters * 100) / 100;
  const roundedMarketLiters = Math.round(marketLiters * 100) / 100;
  const pricePerLiter = 390;
  const payment = Math.round(roundedLiters * pricePerLiter * 100) / 100;
  try {
    const [rows] = await pool.execute(
      `SELECT id, farmer_id AS farmerId, liters, market_liters AS marketLiters,
        price_per_liter AS pricePerLiter, payment, collected_at AS collectedAt
       FROM milk_collections WHERE id = ? LIMIT 1`,
      [collectionId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Collection record not found." });
    const updated = { id: collectionId, farmerId, liters: roundedLiters, marketLiters: roundedMarketLiters, pricePerLiter, payment, collectedAt: `${deliveryDate} 12:00:00` };
    await auditedMutation(req, "update", "milk_collections", collectionId, existing, updated, async (connection) => {
      await connection.execute(
        `UPDATE milk_collections SET farmer_id = ?, liters = ?, market_liters = ?,
          price_per_liter = ?, payment = ?, collected_at = ? WHERE id = ?`,
        [farmerId, roundedLiters, roundedMarketLiters, pricePerLiter, payment, updated.collectedAt, collectionId],
      );
      await syncMonthlyPayment(connection, existing.farmerId, `${String(existing.collectedAt).slice(0, 7)}-01`);
      await syncMonthlyPayment(connection, farmerId, `${deliveryDate.slice(0, 7)}-01`);
    });
    return res.json(updated);
  } catch (error) {
    if (error.code === "ER_NO_REFERENCED_ROW_2") return res.status(400).json({ message: "That farmer could not be found." });
    console.error("Admin collection update failed:", error.message);
    return res.status(500).json({ message: "Unable to update this collection." });
  }
});

app.delete("/api/admin/collections/:collectionId", requireAdminAuth, async (req, res) => {
  const collectionId = Number(req.params.collectionId);
  if (!Number.isSafeInteger(collectionId) || collectionId < 1) return res.status(400).json({ message: "Choose a valid collection." });
  try {
    const [rows] = await pool.execute(
      `SELECT id, farmer_id AS farmerId, liters, market_liters AS marketLiters,
        price_per_liter AS pricePerLiter, payment, collected_at AS collectedAt
       FROM milk_collections WHERE id = ? LIMIT 1`,
      [collectionId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Collection record not found." });
    await auditedMutation(req, "delete", "milk_collections", collectionId, existing, null, async (connection) => {
      await connection.execute("DELETE FROM milk_collections WHERE id = ?", [collectionId]);
      await syncMonthlyPayment(connection, existing.farmerId, `${String(existing.collectedAt).slice(0, 7)}-01`);
    });
    return res.status(204).end();
  } catch (error) {
    console.error("Admin collection deletion failed:", error.message);
    return res.status(500).json({ message: "Unable to delete this collection." });
  }
});

app.get("/api/admin/payments", requireAdminAuth, async (req, res) => {
  try {
    const [payments] = await pool.execute(
      `SELECT p.id, p.farmer_id AS farmerId, f.name AS farmerName,
        p.payment_month AS paymentMonth,
        COALESCE(totals.liters, 0) AS liters, COALESCE(totals.amount, 0) AS amount, p.status,
        p.paid_at AS paidAt, p.paid_by AS paidBy, u.name AS paidByName
       FROM farmer_monthly_payments p
       INNER JOIN farmers f ON f.id = p.farmer_id
       LEFT JOIN users u ON u.id = p.paid_by
       LEFT JOIN (
         SELECT farmer_id, DATE_FORMAT(collected_at, '%Y-%m-01') AS payment_month,
           SUM(liters) AS liters, SUM(payment) AS amount
         FROM milk_collections
         GROUP BY farmer_id, DATE_FORMAT(collected_at, '%Y-%m-01')
       ) totals ON totals.farmer_id = p.farmer_id AND totals.payment_month = p.payment_month
       ORDER BY p.payment_month DESC, f.name`,
    );
    return res.json(payments);
  } catch (error) {
    console.error("Admin payment lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load monthly payment records." });
  }
});

app.post("/api/admin/payments", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.body.farmerId);
  const monthWindow = getMonthWindow(req.body.paymentMonth);
  const status = String(req.body.status || "Pending");
  if (!Number.isSafeInteger(farmerId) || farmerId < 1 || !monthWindow || !["Pending", "Paid"].includes(status)) {
    return res.status(400).json({ message: "Choose a valid farmer, payment month, and status." });
  }
  try {
    const [totalRows] = await pool.execute(
      `SELECT COALESCE(SUM(liters), 0) AS liters, COALESCE(SUM(payment), 0) AS amount
       FROM milk_collections WHERE farmer_id = ? AND collected_at >= ? AND collected_at < ?`,
      [farmerId, monthWindow.start, monthWindow.end],
    );
    const totals = totalRows[0];
    if (Number(totals.liters) <= 0) return res.status(400).json({ message: "There are no deliveries for this farmer and month." });
    const result = await auditedMutation(
      req,
      "create",
      "farmer_monthly_payments",
      (inserted) => inserted.insertId,
      null,
      { farmerId, paymentMonth: monthWindow.start, liters: totals.liters, amount: totals.amount, status },
      async (connection) => {
        const [inserted] = await connection.execute(
          `INSERT INTO farmer_monthly_payments
            (farmer_id, payment_month, liters, amount, status, paid_at, paid_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [farmerId, monthWindow.start, totals.liters, totals.amount, status, status === "Paid" ? new Date() : null, status === "Paid" ? req.user.sub : null],
        );
        return inserted;
      },
    );
    return res.status(201).json({ id: result.insertId, farmerId, paymentMonth: monthWindow.start, ...totals, status });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ message: "A payment record already exists for that farmer and month." });
    if (error.code === "ER_NO_REFERENCED_ROW_2") return res.status(404).json({ message: "Farmer not found." });
    console.error("Admin payment creation failed:", error.message);
    return res.status(500).json({ message: "Unable to create this payment record." });
  }
});

app.put("/api/admin/payments/:paymentId", requireAdminAuth, async (req, res) => {
  const paymentId = Number(req.params.paymentId);
  const status = String(req.body.status || "");
  if (!Number.isSafeInteger(paymentId) || paymentId < 1 || !["Pending", "Paid"].includes(status)) {
    return res.status(400).json({ message: "Choose a valid payment record and status." });
  }
  try {
    const [rows] = await pool.execute(
      `SELECT id, farmer_id AS farmerId, payment_month AS paymentMonth, liters, amount, status
       FROM farmer_monthly_payments WHERE id = ? LIMIT 1`,
      [paymentId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Payment record not found." });
    const updated = { ...existing, status };
    await auditedMutation(req, "update", "farmer_monthly_payments", paymentId, existing, updated, async (connection) => {
      await connection.execute(
        `UPDATE farmer_monthly_payments SET status = ?, paid_at = ?, paid_by = ? WHERE id = ?`,
        [status, status === "Paid" ? new Date() : null, status === "Paid" ? req.user.sub : null, paymentId],
      );
    });
    return res.json(updated);
  } catch (error) {
    console.error("Admin payment update failed:", error.message);
    return res.status(500).json({ message: "Unable to update this payment record." });
  }
});

app.delete("/api/admin/payments/:paymentId", requireAdminAuth, async (req, res) => {
  const paymentId = Number(req.params.paymentId);
  if (!Number.isSafeInteger(paymentId) || paymentId < 1) return res.status(400).json({ message: "Choose a valid payment record." });
  try {
    const [rows] = await pool.execute(
      `SELECT id, farmer_id AS farmerId, payment_month AS paymentMonth, liters, amount, status
       FROM farmer_monthly_payments WHERE id = ? LIMIT 1`,
      [paymentId],
    );
    const existing = rows[0];
    if (!existing) return res.status(404).json({ message: "Payment record not found." });
    await auditedMutation(req, "delete", "farmer_monthly_payments", paymentId, existing, null, async (connection) => {
      await connection.execute("DELETE FROM farmer_monthly_payments WHERE id = ?", [paymentId]);
    });
    return res.status(204).end();
  } catch (error) {
    console.error("Admin payment deletion failed:", error.message);
    return res.status(500).json({ message: "Unable to delete this payment record." });
  }
});

app.get("/api/admin/audit-logs", requireAdminAuth, async (req, res) => {
  try {
    const [entries] = await pool.execute(
      `SELECT id, actor_user_id AS actorUserId, actor_name AS actorName,
        action, table_name AS tableName, record_id AS recordId,
        old_values AS oldValues, new_values AS newValues, created_at AS createdAt
       FROM audit_logs ORDER BY created_at DESC, id DESC`,
    );
    return res.json(entries);
  } catch (error) {
    console.error("Admin audit lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load administrator audit records." });
  }
});

app.get("/api/admin/farmers/:farmerId/collections", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.params.farmerId);
  const monthWindow = req.query.month ? getMonthWindow(req.query.month) : null;
  if (!Number.isSafeInteger(farmerId) || farmerId < 1 || (req.query.month && !monthWindow)) {
    return res.status(400).json({ message: "Choose a valid farmer and optional month." });
  }

  try {
    const [records] = monthWindow
      ? await pool.execute(
        `SELECT id, liters, market_liters AS marketLiters, price_per_liter AS pricePerLiter,
          payment, collected_at AS collectedAt
         FROM milk_collections WHERE farmer_id = ? AND collected_at >= ? AND collected_at < ?
         ORDER BY collected_at DESC`,
        [farmerId, monthWindow.start, monthWindow.end],
      )
      : await pool.execute(
        `SELECT id, liters, market_liters AS marketLiters, price_per_liter AS pricePerLiter,
          payment, collected_at AS collectedAt
         FROM milk_collections WHERE farmer_id = ? ORDER BY collected_at DESC LIMIT 500`,
        [farmerId],
      );
    return res.json(records);
  } catch (error) {
    console.error("Admin farmer history lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load this farmer's delivery history." });
  }
});

app.put("/api/admin/payments/:farmerId/:month", requireAdminAuth, async (req, res) => {
  const farmerId = Number(req.params.farmerId);
  const monthWindow = getMonthWindow(req.params.month);
  if (!Number.isSafeInteger(farmerId) || farmerId < 1 || !monthWindow) {
    return res.status(400).json({ message: "Choose a valid farmer and month." });
  }

  try {
    const [[totals]] = await pool.execute(
      `SELECT COALESCE(SUM(liters), 0) AS liters, COALESCE(SUM(payment), 0) AS amount
       FROM milk_collections WHERE farmer_id = ? AND collected_at >= ? AND collected_at < ?`,
      [farmerId, monthWindow.start, monthWindow.end],
    );
    if (Number(totals.liters) <= 0) {
      return res.status(400).json({ message: "There are no deliveries to pay for in this month." });
    }
    const [existingRows] = await pool.execute(
      `SELECT farmer_id AS farmerId, payment_month AS paymentMonth, liters, amount, status
       FROM farmer_monthly_payments WHERE farmer_id = ? AND payment_month = ? LIMIT 1`,
      [farmerId, monthWindow.start],
    );
    const existing = existingRows[0] || null;
    await auditedMutation(
      req,
      existing ? "update" : "create",
      "farmer_monthly_payments",
      `${farmerId}/${monthWindow.month}`,
      existing,
      { farmerId, paymentMonth: monthWindow.start, liters: totals.liters, amount: totals.amount, status: "Paid" },
      async (connection) => {
        await connection.execute(
          `INSERT INTO farmer_monthly_payments
            (farmer_id, payment_month, liters, amount, status, paid_at, paid_by)
           VALUES (?, ?, ?, ?, 'Paid', CURRENT_TIMESTAMP, ?)
           ON DUPLICATE KEY UPDATE liters = VALUES(liters), amount = VALUES(amount),
             status = 'Paid', paid_at = CURRENT_TIMESTAMP, paid_by = VALUES(paid_by)`,
          [farmerId, monthWindow.start, totals.liters, totals.amount, req.user.sub],
        );
      },
    );
    return res.json({ farmerId, month: monthWindow.month, liters: totals.liters, amount: totals.amount, paymentStatus: "Paid" });
  } catch (error) {
    if (error.code === "ER_NO_REFERENCED_ROW_2") return res.status(404).json({ message: "Farmer not found." });
    console.error("Payment status update failed:", error.message);
    return res.status(500).json({ message: "Unable to update payment status." });
  }
});

async function migrateFarmerDashboard() {
  try {
    const [tables] = await pool.execute(
      "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'farmers' LIMIT 1",
    );
    const farmersTableExists = tables.length > 0;
    const [usersTable] = await pool.execute(
      "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' LIMIT 1",
    );
    const usersTableExists = usersTable.length > 0;

    if (!farmersTableExists || !usersTableExists) {
      return;
    }

    const [farmerColumns] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'farmers' AND COLUMN_NAME = 'user_id'",
    );
    if (!farmerColumns.length) await pool.query("ALTER TABLE farmers ADD COLUMN user_id INT UNSIGNED NULL");

    try {
      const [farmerIndexes] = await pool.query("SHOW INDEX FROM farmers");
      if (!farmerIndexes.some((index) => index.Key_name === "uq_farmers_user_id")) {
        await pool.query("ALTER TABLE farmers ADD UNIQUE KEY uq_farmers_user_id (user_id)");
      }
    } catch (error) {
      if (error.code !== "ER_NO_SUCH_TABLE") throw error;
      return;
    }

    const [farmerForeignKeys] = await pool.execute(
      `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'farmers' AND COLUMN_NAME = 'user_id'
         AND REFERENCED_TABLE_NAME = 'users'`,
    );
    if (!farmerForeignKeys.length) {
      await pool.query("ALTER TABLE farmers ADD CONSTRAINT fk_farmers_user FOREIGN KEY (user_id) REFERENCES users (id)");
    }

    const [collectionColumns] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'milk_collections' AND COLUMN_NAME = 'market_liters'",
    );
    if (!collectionColumns.length) {
      await pool.query("ALTER TABLE milk_collections ADD COLUMN market_liters DECIMAL(10, 2) UNSIGNED NOT NULL DEFAULT 0 AFTER liters");
    }

    const [userColumns] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'",
    );
    if (!userColumns.length) await pool.query("ALTER TABLE users ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'farmer' AFTER password_hash");

    await pool.query(
      `CREATE TABLE IF NOT EXISTS farmer_monthly_payments (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        farmer_id INT UNSIGNED NOT NULL,
        payment_month DATE NOT NULL,
        liters DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0,
        amount DECIMAL(14, 2) UNSIGNED NOT NULL DEFAULT 0,
        status ENUM('Pending', 'Paid') NOT NULL DEFAULT 'Pending',
        paid_at TIMESTAMP NULL DEFAULT NULL,
        paid_by INT UNSIGNED NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_farmer_monthly_payment (farmer_id, payment_month),
        CONSTRAINT fk_monthly_payment_farmer FOREIGN KEY (farmer_id) REFERENCES farmers (id),
        CONSTRAINT fk_monthly_payment_user FOREIGN KEY (paid_by) REFERENCES users (id)
      )`,
    );

    const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    await pool.execute(
      "UPDATE users SET role = CASE WHEN email = ? AND name = ? THEN 'admin' ELSE 'farmer' END",
      [adminEmail, administratorName],
    );
  } catch (error) {
    const isMissingTable = error?.code === "ER_NO_SUCH_TABLE" || /doesn't exist in engine/i.test(String(error?.message || ""));
    if (isMissingTable) {
      return;
    }
    console.error("Migration check failed:", error.message);
  }
}

async function initializeDatabase() {
  if (process.env.VERCEL === "1") {
    const requiredVariables = ["DB_HOST", "DB_USERNAME", "DB_PASSWORD", "DB_NAME", "ADMIN_EMAIL", "JWT_SECRET"];
    const missingVariables = requiredVariables.filter((name) => !process.env[name]);
    if (missingVariables.length) {
      throw new Error(`Missing required Vercel environment variables: ${missingVariables.join(", ")}`);
    }
  }

  pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: dbPort,
    user: process.env.DB_USERNAME || "root",
    password: process.env.DB_PASSWORD || "",
    database: dbName,
    ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: true } : undefined,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true,
  });
  await ensureDatabaseAndSchema();
  await migrateFarmerDashboard();
}

function ensureDatabaseReady() {
  if (!databaseReady) {
    databaseReady = initializeDatabase().catch((error) => {
      databaseReady = null;
      throw error;
    });
  }
  return databaseReady;
}

async function startServer() {
  try {
    await ensureDatabaseReady();
    app.listen(port, () => {
      console.log(`milklineAngInnoent API listening on port ${port}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    if (error?.code === "ECONNREFUSED") {
      const host = process.env.DB_HOST || "localhost";
      const databasePort = Number(process.env.DB_PORT || 3306);
      console.error(`MySQL is refusing connections at ${host}:${databasePort}. Start the XAMPP MySQL service and retry.`);
    }
    if (error && error.stack) console.error(error.stack);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = app;