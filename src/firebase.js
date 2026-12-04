const admin = require("firebase-admin");
const { getFirestore } = require("firebase-admin/firestore");
require("dotenv").config();

const serviceAccount = require("../serviceAccountKey.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = getFirestore(process.env.FIRESTORE_DB_ID || "ai-studio-98532f07-41e5-4a3e-9389-1384d4e2536d");
db.settings({ preferRest: true });

const OUTLET_ID = process.env.OUTLET_ID || "LVwE8FWEnLRHMhvqd2ijgltguAI2";

module.exports = { db, admin, OUTLET_ID };
