/*
 * Corrected Backend for CarCab Application
 *
 * This file consolidates and cleans up the original backend implementation.
 * Major fixes implemented:
 *
 * - Removed duplicate declaration of `verifyEmailCode` to avoid export collisions.
 * - Ensured that the Express `app` is fully configured before exporting via
 *   `functions.https.onRequest(app)`; the export is now at the end of the file.
 * - Added consistent configuration checks for Stripe and Twilio across all
 *   functions that depend on those services to prevent runtime crashes when
 *   configuration values are missing.
 * - Added a `node-fetch` import fallback for environments where the global
 *   `fetch` API is not available (e.g. Node < 18). The code will use the
 *   native `fetch` if available.
 * - Replaced direct `update` calls on Firestore documents that may not exist
 *   with `set({ ... }, { merge: true })` to avoid exceptions when a document
 *   is created for the first time.
 * - Normalised naming fields (e.g. always using `fullName`) and removed
 *   accidental typos like `fllName`.
 * - Added additional error handling around certain Firebase Auth and Stripe
 *   operations to provide clearer responses and avoid silent failures.
 *
 * NOTE: This file assumes that all necessary Firebase configuration values
 * (e.g. Twilio keys, Stripe keys, JWT secrets, etc.) are supplied via
 * `firebase functions:config:set`. If any of those are missing, the
 * corresponding functionality will return a meaningful HTTP error instead of
 * crashing.
 */

const functions = require('firebase-functions/v1');
const twilio = require('twilio');
const Stripe = require('stripe');
const nodemailer = require('nodemailer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const express = require('express');
const bodyParser = require('body-parser');

// Polyfill fetch for Node versions that do not include it by default.
// In Node 18+, fetch is globally available. In earlier versions we fall back
// to node-fetch. We deliberately avoid throwing if node-fetch is not found;
// instead we inform at runtime when `fetch` is used.
let fetchFn;
try {
  // eslint-disable-next-line no-undef
  if (typeof fetch === 'function') {
    fetchFn = fetch;
  } else {
    throw new Error('Global fetch not available');
  }
} catch (e) {
  try {
    // eslint-disable-next-line import/no-unresolved
    fetchFn = require('node-fetch');
  } catch (err) {
    // If node-fetch is not installed, leave fetchFn undefined. Any call
    // attempting to use fetch will throw a descriptive error.
    fetchFn = undefined;
  }
}

// Firebase admin SDK and Firestore references.
const { admin, db } = require('./firebase');

// Import rideshare submodule routes (shared ride group logic).
const rideshare = require('./rideshare');

// Initialize Express app and apply basic middlewares.
const app = express();
app.use(cors({ origin: true }));
app.use(bodyParser.json());

// Twilio configuration.
const twilioAccountSid = functions.config().twilio?.account_sid;
const twilioAuthToken = functions.config().twilio?.auth_token;
const twilioFrom = functions.config().twilio?.from;
let twilioClient;
if (twilioAccountSid && twilioAuthToken) {
  twilioClient = twilio(twilioAccountSid, twilioAuthToken);
}

// Stripe configuration.
const stripeSecret = functions.config().stripe?.secret_key;
const stripe = stripeSecret ? Stripe(stripeSecret) : null;

// JWT secret configuration (fallback to default for local dev). Do not
// hardcode secrets in production; use Firebase config instead.
const JWT_SECRET = functions.config().jwt?.secret || 'XXVIISE_SA_KEY25-00030';

// Nodemailer transporter setup for email verification and notifications.
const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

/*
 * Helper: Send push notification via FCM. Handles errors gracefully.
 */
async function sendPushNotification(token, payload) {
  try {
    await admin.messaging().send({ token, ...payload });
  } catch (err) {
    console.error('FCM error', err);
  }
}

/*
 * Helper: compare and migrate plaintext passwords to bcrypt hashes. Returns
 * false if the password does not match; returns "missing" if no stored
 * password exists; returns true for a match and migrates the stored value
 * to a bcrypt hash. Accepts optional extraPaths to update additional
 * documents when migrating.
 */
async function checkAndMaybeMigrate(storedPassword, plainPassword, userRefToUpdate = null, extraPaths = []) {
  if (!storedPassword) {
    return 'missing';
  }
  // bcrypt hash detection
  if (/^\$2[aby]\$/.test(storedPassword)) {
    return await bcrypt.compare(plainPassword, storedPassword);
  }
  // plaintext password (legacy)
  if (storedPassword === plainPassword) {
    const newHash = await bcrypt.hash(plainPassword, 10);
    if (userRefToUpdate) {
      await userRefToUpdate.set({ password: newHash }, { merge: true });
    }
    for (const p of extraPaths) {
      await db.collection(p.collection).doc(p.docId).set({ [p.field]: newHash }, { merge: true });
    }
    return true;
  }
  return false;
}

/*
 * ======================
 * 🔹 AUTH ROUTES (Express)
 * ======================
 */

// SIGNUP
app.post('/signup', async (req, res) => {
  try {
    const { email, password, role = 'sender', fullName } = req.body;
    if (!email || !password || !fullName) {
      return res.status(400).json({ error: 'Email, password and full name are required' });
    }
    // Determine existing roles from users collection if user already exists.
    const userRef = db.collection('users').doc(email);
    const doc = await userRef.get();
    let existingRoles = [];
    if (doc.exists) {
      const data = doc.data();
      if (data.roles) {
        if (Array.isArray(data.roles)) {
          existingRoles = data.roles;
        } else if (typeof data.roles === 'string') {
          existingRoles = [data.roles];
        }
      }
    }
    // Merge roles and deduplicate.
    let roles = Array.from(new Set([...existingRoles, role]));
    // If both sender and driver roles exist, collapse to 'mixte'.
    if (roles.includes('sender') && roles.includes('driver')) {
      roles = ['mixte'];
    }
    // Hash the password for storage in Firestore.
    const hashedPassword = await bcrypt.hash(password, 10);
    // Create or reuse Firebase Auth user.
    let uid;
    try {
      const userRecord = await admin.auth().createUser({ email, password, displayName: fullName });
      uid = userRecord.uid;
    } catch (err) {
      if (err.code === 'auth/email-already-exists') {
        const existing = await admin.auth().getUserByEmail(email);
        uid = existing.uid;
      } else {
        console.error('Firebase Auth createUser error:', err);
        return res.status(500).json({ error: 'Server error' });
      }
    }
    // Write or merge user document with hashed password and roles.
    await userRef.set(
      {
        uid,
        email,
        password: hashedPassword,
        roles,
        fullName,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    // Populate domain-specific collections (drivers or senders).
    if (role === 'driver') {
      await db.collection('drivers').doc(uid).set(
        {
          fullName,
          email,
          created_at: admin.firestore.FieldValue.serverTimestamp(),
          // Do not set isAvailable by default. Drivers start offline (isOnline = false)
          // and are considered available by default when online. Missing isAvailable
          // field will be treated as available by the dispatch logic.
          driverLevel: 'regular',
          rating: 5,
          tipsBalance: 0.0,
          tip: 0.0,
          photoUrl: '',
          ratingStars: 0,
          lastThreshold: 0,
          location: {
            latitude: 0,
            longitude: 0,
          },
          isOnline: false,
          totalRatings: 0,
          ratingSum: 0,
          status: 'pending',
          // Store the hashed password for web login fallback
          webPassword: hashedPassword,
        },
        { merge: true }
      );
    } else {
      // Sender role or mixte.
      await db.collection('senders').doc(uid).set(
        {
          uid,
          email,
          fullName,
          role: 'sender',
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          // Store the hashed password for web login fallback
          webPassword: hashedPassword,
        },
        { merge: true }
      );
    }
    const token = jwt.sign({ email, roles, uid }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({ token, email, roles, uid });
  } catch (err) {
    console.error('Signup error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// LOGIN
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis' });
    }
    const userRef = db.collection('users').doc(email);
    const userDoc = await userRef.get();
    // 1) Check users collection (web login)
    if (userDoc.exists) {
      const userData = userDoc.data();
      const storedPassword = userData.password || '';
      const ok = await checkAndMaybeMigrate(storedPassword, password, userRef);
      if (!ok) {
        return res.status(400).json({ error: 'Incorrect password' });
      }
      const token = jwt.sign(
        { email: userData.email, roles: userData.roles, uid: userData.uid },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      return res.json({
        token,
        uid: userData.uid,
        email: userData.email,
        roles: userData.roles || [],
        fullName: userData.fullName || '',
        phone: userData.phone || '',
      });
    }
    // 2) If not found in users collection, search domain collections.
    let domainRole = null;
    let domainDoc = null;
    const driverQuery = await db.collection('drivers').where('email', '==', email).limit(1).get();
    if (!driverQuery.empty) {
      domainRole = 'driver';
      domainDoc = driverQuery.docs[0];
    } else {
      const senderQuery = await db.collection('senders').where('email', '==', email).limit(1).get();
      if (!senderQuery.empty) {
        domainRole = 'sender';
        domainDoc = senderQuery.docs[0];
      }
    }
    if (domainDoc) {
      const data = domainDoc.data();
      const storedWebPassword = data.webPassword || '';
      if (storedWebPassword) {
        const ok = await checkAndMaybeMigrate(storedWebPassword, password, userRef, [
          { collection: domainRole === 'driver' ? 'drivers' : 'senders', docId: domainDoc.id, field: 'webPassword' },
        ]);
        if (!ok) {
          return res.status(400).json({ error: 'Incorrect password' });
        }
        const uid = domainDoc.id;
        const roles = [domainRole];
        await userRef.set(
          {
            uid,
            email,
            roles,
            fullName: data.name || data.fullName || '',
            phone: data.phone || '',
            createdAt: new Date(),
          },
          { merge: true }
        );
        const token = jwt.sign({ email, roles, uid }, JWT_SECRET, { expiresIn: '7d' });
        return res.json({ token, uid, email, roles, fullName: data.name || data.fullName || '', phone: data.phone || '' });
      }
      // fallthrough to Firebase Auth fallback if no webPassword stored
    }
    // 3) Fallback -> Firebase Auth signInWithPassword
    const firebaseApiKey = functions.config().app?.firebase_api_key;
    if (!firebaseApiKey) {
      console.warn('Firebase API key not configured; cannot verify mobile users');
      return res.status(400).json({ error: 'User not found' });
    }
    if (!fetchFn) {
      return res.status(500).json({ error: 'Fetch not available in this runtime' });
    }
    try {
      const authRes = await fetchFn(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseApiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, returnSecureToken: true }),
        }
      );
      const authData = await authRes.json();
      if (!authRes.ok) {
        return res.status(400).json({ error: 'Invalid credentials' });
      }
      const uid = authData.localId;
      let roles = [];
      const driverDocSnap = await db.collection('drivers').doc(uid).get();
      if (driverDocSnap.exists) roles.push('driver');
      const senderDocSnap = await db.collection('senders').doc(uid).get();
      if (senderDocSnap.exists) roles.push('sender');
      let fullName = '';
      let phone = '';
      if (senderDocSnap.exists) {
        const d = senderDocSnap.data();
        fullName = d.name || d.fullName || '';
        phone = d.phone || '';
      }
      if (driverDocSnap.exists) {
        const d = driverDocSnap.data();
        fullName = fullName || d.name || d.fullName || '';
        phone = phone || d.phone || '';
      }
      await userRef.set({ uid, email, roles, fullName, phone, createdAt: new Date() }, { merge: true });
      const token = jwt.sign({ email, roles, uid }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ token, email, roles, uid, fullName, phone });
    } catch (e) {
      console.error('Firebase signIn fallback error:', e);
      return res.status(500).json({ error: 'Server error' });
    }
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

/*
 * ==============================
 * 🔹 Password and Token Handling
 * ==============================
 */

// Create a web-specific password (protected route).
app.post('/createWebPassword', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer (.+)$/);
    if (!match) return res.status(401).json({ error: 'Missing auth token' });
    const idToken = match[1];
    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;
    const email = decoded.email;
    if (!email) return res.status(400).json({ error: 'No email in token' });
    const { password } = req.body;
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password required (min 6 chars)' });
    }
    const hashed = await bcrypt.hash(password, 10);
    await db.collection('users').doc(email).set(
      {
        uid,
        email,
        password: hashed,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('createWebPassword error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Change password with validation and cascading updates.
app.post('/changePassword', async (req, res) => {
  try {
    const { email, oldPassword, newPassword } = req.body;
    if (!email || !oldPassword || !newPassword) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    // Password complexity rules.
    const regex = /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[!?@#$%^&*()_\-+=~{}\[\]:;"'<>,./\\|]).{8,16}$/;
    const hasAccent = /[àâäéèêëîïôöùûüç]/i.test(newPassword);
    const hasSpace = /\s/.test(newPassword);
    if (hasAccent)
      return res.status(400).json({ error: 'Password must not contain accented letters.' });
    if (hasSpace)
      return res.status(400).json({ error: 'Password must not contain spaces.' });
    if (!regex.test(newPassword)) {
      return res.status(400).json({
        error: 'Password must be 8–16 characters long, contain one uppercase, one number, and one symbol (!?@#$...).',
      });
    }
    const userRef = db.collection('users').doc(email);
    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: 'User not found' });
    }
    const userData = userDoc.data();
    const storedPassword = userData.password;
    const passwordMatch = await bcrypt.compare(oldPassword, storedPassword);
    if (!passwordMatch) {
      return res.status(400).json({ error: 'Incorrect old password' });
    }
    const hashedNew = await bcrypt.hash(newPassword, 10);
    await userRef.set({ password: hashedNew }, { merge: true });
    if (userData.roles?.includes('driver') || userData.roles?.includes('mixte')) {
      const driverDocs = await db.collection('drivers').where('email', '==', email).get();
      for (const doc of driverDocs.docs) {
        await doc.ref.set({ webPassword: hashedNew }, { merge: true });
      }
    }
    if (userData.roles?.includes('sender') || userData.roles?.includes('mixte')) {
      const senderDocs = await db.collection('senders').where('email', '==', email).get();
      for (const doc of senderDocs.docs) {
        await doc.ref.set({ webPassword: hashedNew }, { merge: true });
      }
    }
    try {
      const existing = await admin.auth().getUserByEmail(email);
      if (existing?.uid) {
        await admin.auth().updateUser(existing.uid, { password: newPassword });
        await admin.auth().revokeRefreshTokens(existing.uid);
      }
    } catch (err) {
      console.error('Firebase Auth updateUser error:', err.message);
    }
    return res.status(200).json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    console.error('changePassword error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Validate token against JWT secret and token revocation timestamp.
app.post('/validateToken', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ valid: false });
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await admin.auth().getUser(decoded.uid);
    if (user.tokensValidAfterTime) {
      const validAfter = new Date(user.tokensValidAfterTime).getTime();
      const issuedAt = decoded.iat * 1000;
      if (issuedAt < validAfter) {
        return res.status(401).json({ valid: false });
      }
    }
    return res.json({ valid: true });
  } catch (err) {
    return res.status(401).json({ valid: false });
  }
});

// Sync password from mobile clients and revoke sessions.
app.post('/syncPasswordFromMobile', async (req, res) => {
  try {
    const { uid, email, newPassword } = req.body;
    if (!uid || !email || !newPassword) {
      return res.status(400).json({ success: false, error: 'Missing uid, email, or newPassword' });
    }
    const regex = /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[!?@#$%^&*()_\-+=~{}\[\]:;"'<>,./\\|]).{8,16}$/;
    const hasAccent = /[àâäéèêëîïôöùûüç]/i.test(newPassword);
    const hasSpace = /\s/.test(newPassword);
    if (hasAccent)
      return res.status(400).json({ success: false, error: 'Password must not contain accented letters.' });
    if (hasSpace)
      return res.status(400).json({ success: false, error: 'Password must not contain spaces.' });
    if (!regex.test(newPassword)) {
      return res.status(400).json({
        success: false,
        error: 'Password must be 8–16 characters long, contain one uppercase, one number, and one symbol (!?@#$...).',
      });
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    const userRef = db.collection('users').doc(email);
    const userDoc = await userRef.get();
    if (userDoc.exists) {
      const roles = userDoc.data().roles || [];
      await userRef.set({ password: hashed }, { merge: true });
      if (roles.includes('driver') || roles.includes('mixte')) {
        const dSnap = await db.collection('drivers').where('email', '==', email).get();
        for (const d of dSnap.docs) {
          await d.ref.set({ webPassword: hashed }, { merge: true });
        }
      }
      if (roles.includes('sender') || roles.includes('mixte')) {
        const sSnap = await db.collection('senders').where('email', '==', email).get();
        for (const s of sSnap.docs) {
          await s.ref.set({ webPassword: hashed }, { merge: true });
        }
      }
    }
    const userRecord = await admin.auth().getUser(uid);
    await admin.auth().updateUser(uid, { password: newPassword });
    await admin.auth().revokeRefreshTokens(uid);
    await db.collection('users').doc(email).set(
      { lastPasswordChange: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    return res.status(200).json({ success: true, message: '✅ Password synchronized, sessions revoked across all devices' });
  } catch (err) {
    console.error('❌ syncPasswordFromMobile error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Server error' });
  }
});

/*
 * ======================
 * 🔹 Email Verification
 * ======================
 */

// Send an email verification code. Expects { uid, email } in the body.
exports.sendEmailCode = functions.https.onRequest(async (req, res) => {
  try {
    const { uid, email } = req.body;
    if (!uid || !email) {
      return res.status(400).send('Missing uid or email');
    }
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    await db.collection('drivers').doc(uid).set(
      {
        emailVerificationCode: code,
        emailVerificationExpires: admin.firestore.Timestamp.fromDate(
          new Date(Date.now() + 24 * 60 * 60 * 1000)
        ),
      },
      { merge: true }
    );
    const mailOptions = {
      from: `CarCab <${functions.config().email.user}>`,
      to: email,
      subject: 'CarCab Email Verification',
      text: `Hello,\n\nYour verification code is: ${code}\n\nValid for 24 hours.\n`,
    };
    await transporter.sendMail(mailOptions);
    res.status(200).send({ success: true });
  } catch (err) {
    console.error('sendEmailCode error:', err);
    res.status(500).send({ error: err.message });
  }
});

// Verify an email verification code exactly once. Duplicate declarations are removed.
exports.verifyEmailCode = functions.https.onRequest(async (req, res) => {
  try {
    const { uid, code } = req.body;
    if (!uid || !code) {
      return res.status(400).send('Missing uid or code');
    }
    const doc = await admin.firestore().collection('drivers').doc(uid).get();
    if (!doc.exists) return res.status(404).send('Driver not found');
    const data = doc.data();
    const storedCode = data?.emailVerificationCode;
    const expiresAt = data?.emailVerificationExpires;
    if (!storedCode) return res.status(400).send({ valid: false, reason: 'No code' });
    if (expiresAt && expiresAt.toDate() < new Date()) {
      return res.status(400).send({ valid: false, reason: 'Expired' });
    }
    if (storedCode !== code) {
      return res.status(400).send({ valid: false, reason: 'Invalid' });
    }
    await admin.firestore().collection('drivers').doc(uid).set(
      { emailVerified: true },
      { merge: true }
    );
    return res.status(200).send({ valid: true });
  } catch (err) {
    console.error('verifyEmailCode error:', err);
    res.status(500).send({ error: err.message });
  }
});

/*
 * ======================
 * 🔹 Phone Verification
 * ======================
 */

// Send phone verification code via Twilio. Requires proper Twilio config.
exports.sendPhoneCode = functions.https.onRequest(async (req, res) => {
  try {
    const { uid, phone } = req.body;
    if (!uid || !phone) {
      return res.status(400).send('Missing uid or phone');
    }
    if (!twilioClient || !twilioFrom) {
      return res.status(500).send('Twilio not configured ❌');
    }
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    await admin.firestore().collection('drivers').doc(uid).set(
      {
        phoneVerificationCode: code,
        phoneVerificationExpires: admin.firestore.Timestamp.fromDate(
          new Date(Date.now() + 24 * 60 * 60 * 1000)
        ),
      },
      { merge: true }
    );
    await twilioClient.messages.create({
      from: twilioFrom,
      to: phone,
      body: `Your CarCab verification code is: ${code}. Valid for 24 hours.`,
    });
    res.status(200).send({ success: true });
  } catch (err) {
    console.error('sendPhoneCode error:', err);
    res.status(500).send({ error: err.message });
  }
});

// Verify phone code.
exports.verifyPhoneCode = functions.https.onRequest(async (req, res) => {
  try {
    const { uid, code } = req.body;
    if (!uid || !code) {
      return res.status(400).send('Missing uid or code');
    }
    const doc = await admin.firestore().collection('drivers').doc(uid).get();
    if (!doc.exists) return res.status(404).send('Driver not found');
    const data = doc.data();
    const storedCode = data?.phoneVerificationCode;
    const expiresAt = data?.phoneVerificationExpires;
    if (!storedCode) return res.status(400).send({ valid: false, reason: 'No code' });
    if (expiresAt && expiresAt.toDate() < new Date()) {
      return res.status(400).send({ valid: false, reason: 'Expired' });
    }
    if (storedCode !== code) {
      return res.status(400).send({ valid: false, reason: 'Invalid' });
    }
    await admin.firestore().collection('drivers').doc(uid).set(
      { phoneVerified: true },
      { merge: true }
    );
    return res.status(200).send({ valid: true });
  } catch (err) {
    console.error('verifyPhoneCode error:', err);
    res.status(500).send({ error: err.message });
  }
});

// Verifify phone number rider/sender side starts here

/*
 * ==============================
 * 🔹 SENDER VERIFICATION (PHONE + EMAIL)
 * ==============================
 */

// 📌 1️⃣ Sender: send phone verification code
app.post('/sender/sendPhoneCode', async (req, res) => {
  try {
    const { phone } = req.body;

    // Only the phone number is required at this stage.  The email will
    // be provided later when verifying the email address.  If the phone
    // is missing, abort early.
    if (!phone) {
      return res.status(400).json({ error: 'Missing phone' });
    }

    if (!twilioClient || !twilioFrom) {
      return res.status(500).json({ error: 'Twilio not configured' });
    }

    // Check if the phone number is already associated with an existing
    // sender or driver.  We normalise the phone to lower case for
    // consistency, although phone numbers are numeric.  If the number
    // already exists in the database, reject the request to prevent
    // duplicate accounts.
    const existingSender = await db.collection('senders').where('phone', '==', phone).limit(1).get();
    const existingDriver = await db.collection('drivers').where('phone', '==', phone).limit(1).get();
    if (!existingSender.empty || !existingDriver.empty) {
      return res.status(400).json({ error: 'Phone already registered. Please choose another number.' });
    }

    // Generate a 6‑digit verification code
    const code = Math.floor(100000 + Math.random() * 900000).toString();

    // Store the code keyed by phone.  We use a separate collection
    // (sender_verifications_phone) to avoid collisions with email
    // verifications.  The document id is the phone number itself to
    // facilitate lookup when verifying.
    await db.collection('sender_verifications_phone').doc(phone).set({
      phone,
      code,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: admin.firestore.Timestamp.fromDate(
        new Date(Date.now() + 10 * 60 * 1000) // 10 minutes expiration
      ),
      verified: false,
    }, { merge: true });

    // Send the SMS with Twilio A2P.  The phone number must be in E.164
    // format (+1XXXXXXXXXX) as provided by the client.
    await twilioClient.messages.create({
      from: twilioFrom,
      to: phone,
      body: `Your CarCab verification code is: ${code}`,
    });

    res.json({ success: true });

  } catch (err) {
    console.error('sender/sendPhoneCode error:', err);
    res.status(500).json({ error: err.message });
  }
});


// 📌 2️⃣ Sender: verify phone code
app.post('/sender/verifyPhoneCode', async (req, res) => {
  try {
    const { phone, code } = req.body;

    // Both the phone and the code are required to verify the
    // verification attempt.  If either is missing, return an error.
    if (!phone || !code) {
      return res.status(400).json({ error: 'Missing phone or code' });
    }

    // Lookup the stored verification by phone
    const snap = await db.collection('sender_verifications_phone').doc(phone).get();
    if (!snap.exists) {
      return res.status(404).json({ valid: false, message: 'No verification found' });
    }

    const data = snap.data();

    // Compare the code
    if (data.code !== code) {
      return res.status(400).json({ valid: false, message: 'Incorrect code' });
    }

    // Check expiry
    if (data.expiresAt.toDate() < new Date()) {
      return res.status(400).json({ valid: false, message: 'Code expired' });
    }

    // Mark verified
    await snap.ref.set({ verified: true }, { merge: true });

    return res.json({ valid: true });

  } catch (err) {
    console.error('sender/verifyPhoneCode error:', err);
    res.status(500).json({ error: err.message });
  }
});


// 📌 3️⃣ Sender: send email verification code
app.post('/sender/sendEmailCode', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Missing email' });
    }

    // Check if the email is already associated with an existing sender
    // or driver.  If found, reject the request to prevent re‑use of
    // verified email addresses.
    const existingSenderEmail = await db.collection('senders').where('email', '==', email).limit(1).get();
    const existingDriverEmail = await db.collection('drivers').where('email', '==', email).limit(1).get();
    if (!existingSenderEmail.empty || !existingDriverEmail.empty) {
      return res.status(400).json({ error: 'Email already registered. Please use another email.' });
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();

    // Save under sender_email_verifications/{email}
    await db.collection('sender_email_verifications').doc(email).set({
      code,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: admin.firestore.Timestamp.fromDate(
        new Date(Date.now() + 10 * 60 * 1000)
      ),
      verified: false,
    }, { merge: true });

    // Send email
    await transporter.sendMail({
      from: `CarCab <${process.env.EMAIL_USER}>`,
      to: email,
      subject: 'CarCab Email Verification',
      text: `Your verification code is: ${code}`,
    });

    return res.json({ success: true });

  } catch (err) {
    console.error('sender/sendEmailCode error:', err);
    res.status(500).json({ error: err.message });
  }
});


// 📌 4️⃣ Sender: verify email code
app.post('/sender/verifyEmailCode', async (req, res) => {
  try {
    const { email, code } = req.body;

    if (!email || !code) {
      return res.status(400).json({ error: 'Missing email or code' });
    }

    const snap = await db.collection('sender_email_verifications').doc(email).get();
    if (!snap.exists) {
      return res.status(404).json({ valid: false, message: 'No verification found' });
    }

    const data = snap.data();

    if (data.code !== code) {
      return res.status(400).json({ valid: false, message: 'Incorrect code' });
    }

    if (data.expiresAt.toDate() < new Date()) {
      return res.status(400).json({ valid: false, message: 'Code expired' });
    }

    await snap.ref.set({ verified: true }, { merge: true });

    return res.json({ valid: true });

  } catch (err) {
    console.error('sender/verifyEmailCode error:', err);
    res.status(500).json({ error: err.message });
  }
});


// Verify phone code for riders/sender side ends here




/*
 * ======================
 * 🔹 Stripe Integration
 * ======================
 */

// Test Stripe configuration endpoint.
exports.testStripe = functions.https.onRequest((req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe key missing. Configure with: firebase functions:config:set stripe.secret_key=sk_test_xxx' });
  }
  return res.json({ success: true, message: 'Stripe key loaded successfully!' });
});

// Create a Stripe customer.
exports.createStripeCustomer = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { email, name, uid } = req.body;
    if (!email || !uid) return res.status(400).send('Missing email or uid');
    const customer = await stripe.customers.create({ email, name: name || 'CarCab User' });
    await admin.firestore().collection('senders').doc(uid).set(
      { stripeCustomerId: customer.id },
      { merge: true }
    );
    res.status(200).send({ customerId: customer.id });
  } catch (error) {
    console.error('Stripe createCustomer error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Add a payment method and set it as default for a customer.
exports.addPaymentMethod = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { uid, paymentMethodId, email, name, brand, last4, expMonth, expYear } = req.body;
    if (!uid || !paymentMethodId) {
      return res.status(400).json('Missing uid or paymentMethodId');
    }
    const senderRef = admin.firestore().collection('senders').doc(uid);
    const senderSnap = await senderRef.get();
    if (!senderSnap.exists) return res.status(404).json('Sender not found');
    const senderData = senderSnap.data();
    let customerId = senderData.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: email || senderData.email,
        name: name || senderData.fullName || 'CarCab User',
      });
      customerId = customer.id;
      await senderRef.set({ stripeCustomerId: customerId }, { merge: true });
    }
    await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });
    let cardData;
    if (!brand || !last4) {
      const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
      cardData = pm.card;
    } else {
      cardData = {
        brand,
        last4,
        exp_month: expMonth,
        exp_year: expYear,
      };
    }
    await senderRef.collection('cards').doc(paymentMethodId).set(
      {
        brand: cardData.brand,
        last4: cardData.last4,
        expMonth: cardData.exp_month,
        expYear: cardData.exp_year,
        isDefault: true,
        addedAt: admin.firestore.FieldValue.serverTimestamp(),
      }
    );
    await senderRef.set(
      { stripePaymentMethodId: paymentMethodId },
      { merge: true }
    );
    return res.status(200).json({
      success: true,
      paymentMethodId,
      card: {
        brand: cardData.brand,
        last4: cardData.last4,
        expMonth: cardData.exp_month,
        expYear: cardData.exp_year,
      },
    });
  } catch (error) {
    console.error('Stripe addPaymentMethod error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Create a payment intent for general payments.
exports.createPaymentIntent = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) {
      console.error('Stripe not configured');
      return res.status(500).json({ error: 'Stripe not configured' });
    }
    const { uid, amount, currency } = req.body;
    if (!uid || !amount || !currency) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const userDoc = await admin.firestore().collection('senders').doc(uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: 'User not found in Firestore' });
    }
    const userData = userDoc.data();
    const customerId = userData.stripeCustomerId;
    if (!customerId) {
      return res.status(400).json({ error: 'No Stripe customer ID found' });
    }
    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency,
      customer: customerId,
      automatic_payment_methods: { enabled: true },
    });
    return res.status(200).json({ clientSecret: paymentIntent.client_secret });
  } catch (err) {
    console.error('Stripe error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Capture a previously created payment intent.
exports.capturePayment = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { paymentIntentId } = req.body;
    if (!paymentIntentId) return res.status(400).send('Missing paymentIntentId');
    const intent = await stripe.paymentIntents.capture(paymentIntentId);
    res.status(200).send({ status: intent.status });
  } catch (error) {
    console.error('Stripe capture error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Cancel a payment intent.
exports.cancelPayment = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { paymentIntentId } = req.body;
    if (!paymentIntentId) return res.status(400).send('Missing paymentIntentId');
    const intent = await stripe.paymentIntents.cancel(paymentIntentId);
    res.status(200).send({ status: intent.status });
  } catch (error) {
    console.error('Stripe cancel error:', error);
    res.status(500).json({ error: error.message });
  }
});

/*
 * ====== RideShare Stripe Payment ======
 */

exports.createRidePaymentIntent = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({ error: 'Stripe not configured' });
    }
    const { uid, rideId, amount, paymentMethodId } = req.body;
    if (!uid || !rideId || !amount || !paymentMethodId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const senderDoc = await db.collection('senders').doc(uid).get();
    if (!senderDoc.exists) {
      return res.status(404).json({ error: 'Sender not found' });
    }
    const senderData = senderDoc.data();
    const customerId = senderData.stripeCustomerId;
    if (!customerId) {
      return res.status(400).json({ error: 'No Stripe customer ID found' });
    }
    // Create a PaymentIntent to hold the rider’s funds.  Do not confirm
    // here; confirmation will be performed client‑side using the
    // Stripe SDK.  We specify manual capture so that the authorization
    // remains pending until the ride completes or is cancelled.  The
    // payment_method is attached but not confirmed.
    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(amount * 100),
      currency: 'usd',
      customer: customerId,
      payment_method: paymentMethodId,
      // Let Stripe decide the confirmation method automatically.  We
      // explicitly set capture_method to manual so the charge is only
      // captured when the ride completes.  The client will confirm via
      // the Stripe SDK.
      capture_method: 'manual',
      metadata: {
        uid: uid,
        rideId: rideId,
        type: 'rideshare',
      },
    });
    // Persist the PaymentIntent details in ride_requests.  Use set with
    // merge to create or update the document without failing if it
    // doesn’t exist yet.
    await db.collection('ride_requests').doc(rideId).set(
      {
        paymentIntentId: paymentIntent.id,
        paymentMethodId: paymentMethodId,
        amountAuthorized: amount,
        paymentStatus: 'requires_confirmation',
      },
      { merge: true }
    );
    return res.status(200).json({ clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id });
  } catch (error) {
    console.error('createRidePaymentIntent error:', error);
    return res.status(500).json({ error: error.message });
  }
});

exports.captureRidePayment = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { paymentIntentId, finalAmount, rideId } = req.body;
    if (!paymentIntentId || !finalAmount || !rideId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    await stripe.paymentIntents.update(paymentIntentId, { amount: Math.round(finalAmount * 100) });
    const intent = await stripe.paymentIntents.capture(paymentIntentId);
    await db.collection('ride_requests').doc(rideId).set(
      {
        paymentStatus: 'captured',
        finalAmount: finalAmount,
        capturedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return res.status(200).json({ status: intent.status });
  } catch (error) {
    console.error('captureRidePayment error:', error);
    return res.status(500).json({ error: error.message });
  }
});

exports.cancelRidePayment = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Stripe not configured' });
    const { paymentIntentId, rideId } = req.body;
    if (!paymentIntentId || !rideId) {
      return res.status(400).json({ error: 'Missing paymentIntentId or rideId' });
    }
    const intent = await stripe.paymentIntents.cancel(paymentIntentId);
    await db.collection('ride_requests').doc(rideId).set(
      {
        paymentStatus: 'canceled',
        canceledAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return res.status(200).json({ status: intent.status });
  } catch (error) {
    console.error('cancelRidePayment error:', error);
    res.status(500).json({ error: error.message });
  }
});

/*
 * ============================
 * 🔹 STRIPE PAYOUTS (DRIVERS)
 * ============================
 */

// Create or retrieve the driver’s Stripe Express Connected Account
async function getOrCreateDriverAccount(uid, email, fullName) {
  if (!stripe) throw new Error('Stripe not configured');

  const driverRef = db.collection('drivers').doc(uid);
  const driverDoc = await driverRef.get();
  if (!driverDoc.exists) throw new Error('Driver not found');

  let data = driverDoc.data();
  let accountId = data.stripeAccountId;

  // If already exists → return
  if (accountId) return accountId;

  // Otherwise → create a new Connected Account
  const account = await stripe.accounts.create({
    type: "express",
    country: "US",
    email: email,
    capabilities: {
      transfers: { requested: true }
    },
    business_type: "individual",
    business_profile: {
      product_description: "CarCab Driver Payouts"
    },
    individual: {
      first_name: fullName ? fullName.split(" ")[0] : "CarCab",
      last_name: fullName ? fullName.split(" ")[1] || "Driver" : "Driver",
      email: email
    }
  });

  // Save account ID in Firestore
  await driverRef.set({ stripeAccountId: account.id }, { merge: true });

  return account.id;
}

/*
 * ============================
 * 🔥 INSTANT PAYOUT (DEBIT CARD)
 * ============================
 */
/*
 * ============================
 * 🔥 STRIPE PAYOUTS — TEST MODE
 * ============================
 *
 * Aucune création de compte Express.
 * Aucun onboarding.
 * Aucun payout réel.
 *
 * On simule un retrait :
 * - transfert interne Stripe test
 * - enregistrement Firestore
 * - retrait affiché dans l’app Driver
 */

exports.withdrawInstant = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: "Stripe not configured" });

    const { uid, amount } = req.body;
    if (!uid || !amount) return res.status(400).json({ error: "Missing uid or amount" });

    const driverRef = db.collection("drivers").doc(uid);
    const driverSnap = await driverRef.get();
    if (!driverSnap.exists) return res.status(404).json({ error: "Driver not found" });

    // Amount
    const amountInCents = Math.round(amount * 100);
    const fee = 125; // $1.25 fee
    const received = amountInCents - fee;

    if (received <= 0) {
      return res.status(400).json({ error: "Amount too low after fee" });
    }

    // Stripe Test "simulated" transfer
    const transfer = await stripe.transfers.create({
      amount: received,
      currency: "usd",
      destination: process.env.TEST_PLATFORM_STRIPE_ACC || undefined, // not required in test
      description: "CarCab TEST Instant Cashout"
    });

    // Log Firestore
    await driverRef.collection("transactions").add({
      type: "withdraw",
      payoutType: "instant_test",
      amount: amount,
      fee: fee / 100,
      finalAmount: received / 100,
      transferId: transfer.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      success: true,
      simulated: true,
      finalAmount: received / 100,
      transferId: transfer.id
    });

  } catch (e) {
    console.error("withdrawInstant TEST ERROR:", e);
    return res.status(500).json({ error: e.message });
  }
});


exports.withdrawToBankTest = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: "Stripe not configured" });

    const { uid, amount } = req.body;
    if (!uid || !amount) return res.status(400).json({ error: "Missing uid or amount" });

    const driverRef = db.collection("drivers").doc(uid);
    const driverSnap = await driverRef.get();
    if (!driverSnap.exists) return res.status(404).json({ error: "Driver not found" });

    const amountInCents = Math.round(amount * 100);

    // Test transfer (no real payout)
    const transfer = await stripe.transfers.create({
      amount: amountInCents,
      currency: "usd",
      description: "CarCab TEST Bank Cashout"
    });

    // Log Firestore
    await driverRef.collection("transactions").add({
      type: "withdraw",
      payoutType: "bank_test",
      amount: amount,
      finalAmount: amount,
      transferId: transfer.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      success: true,
      simulated: true,
      amount,
      transferId: transfer.id
    });

  } catch (e) {
    console.error("withdrawToBank TEST ERROR:", e);
    return res.status(500).json({ error: e.message });
  }
});

/*
 * ============================
 * 🔵 NORMAL PAYOUT (BANK)
 * ============================
 */
exports.withdrawToBankLive = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({ error: "Stripe not configured" });
    }

    const { uid, amount } = req.body;
    if (!uid || !amount) return res.status(400).json({ error: "Missing uid or amount" });

    const driverRef = db.collection('drivers').doc(uid);
    const driverDoc = await driverRef.get();
    if (!driverDoc.exists) return res.status(404).json({ error: "Driver not found" });

    const driver = driverDoc.data();
    const email = driver.email;
    const fullName = driver.fullName || "CarCab Driver";

    // Get or create Stripe connected account
    const accountId = await getOrCreateDriverAccount(uid, email, fullName);

    const amountInCents = Math.round(amount * 100);

    // Transfer from platform → connected account
    const transfer = await stripe.transfers.create({
      amount: amountInCents,
      currency: "usd",
      destination: accountId,
      description: "CarCab Standard Cashout"
    });

    // Standard payout to bank
    const payout = await stripe.payouts.create({
      amount: amountInCents,
      currency: "usd"
    }, {
      stripeAccount: accountId
    });

    await driverRef.collection("transactions").add({
      type: "withdraw",
      payoutType: "bank",
      amount: amount,
      commission: 0,
      finalAmount: amount,
      stripeTransferId: transfer.id,
      stripePayoutId: payout.id,
      date: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      success: true,
      amount,
      transferId: transfer.id,
      payoutId: payout.id
    });

  } catch (error) {
    console.error("withdrawToBank error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// STRIPE DONE

/*
 * ======================
 * 🔹 Twilio SMS Function
 * ======================
 */

exports.sendSms = functions.https.onRequest(async (req, res) => {
  if (!twilioClient || !twilioFrom) {
    res.status(500).send('Twilio not configured');
    return;
  }
  const to = req.query.to || req.body.to;
  const message = req.query.message || req.body.message;
  if (!to || !message) {
    res.status(400).send('Missing parameters');
    return;
  }
  try {
    await twilioClient.messages.create({ from: twilioFrom, to, body: message });
    res.status(200).send('SMS sent');
  } catch (err) {
    console.error('Twilio SMS error', err);
    res.status(500).send('Failed to send SMS');
  }
});

/*
 * ======================
 * 🔹 Firestore Triggers
 * ======================
 */

exports.onOrderCreated = functions.firestore
  .document('orders/{orderId}')
  .onCreate(async (snap, ctx) => {
    const order = snap.data();
    if (!order || order.status !== 'pending') return;
    const payload = {
      notification: {
        title: 'New order available',
        body: `Pickup: ${order.pickupAddress || ''} → Dropoff: ${order.dropoffAddress || ''}`,
      },
      data: {
        orderId: ctx.params.orderId,
        type: 'new_order',
      },
    };
    await admin.messaging().sendToTopic('drivers', payload);
  });

exports.onOrderUpdated = functions.firestore
  .document('orders/{orderId}')
  .onUpdate(async (change, ctx) => {
    const before = change.before.data();
    const after = change.after.data();
    const orderId = ctx.params.orderId;
    if (before.status === 'pending' && after.status === 'accepted') {
      const driverName = after.driverName || 'Your driver';
      const pickupCode = after.pickupCode || '';
      const senderUid = after.senderId;
      const senderPhone = after.senderPhone;
      if (senderUid) {
        const tokensSnap = await admin
          .firestore()
          .collection('users')
          .doc(senderUid)
          .collection('tokens')
          .get();
        const tokens = tokensSnap.docs.map((d) => d.data().token);
        const payload = {
          notification: {
            title: 'Your driver is on the way',
            body: `${driverName} accepted your order. Code: ${pickupCode}`,
          },
          data: { orderId, type: 'order_accepted' },
        };
        await Promise.all(tokens.map((t) => sendPushNotification(t, payload)));
      }
      if (twilioClient && twilioFrom && senderPhone) {
        try {
          await twilioClient.messages.create({
            from: twilioFrom,
            to: senderPhone,
            body: `Your driver ${driverName} is on the way. Pickup code: ${pickupCode}`,
          });
        } catch (err) {
          console.error('Twilio SMS error', err);
        }
      }
    }
    if (before.status !== 'completed' && after.status === 'completed') {
      const payout = parseFloat(after.payout || 0);
      const tip = parseFloat(after.tip || 0);
      let driverPercent;
      if (payout < 15) {
        driverPercent = 0.9;
      } else if (payout >= 60) {
        driverPercent = 0.8;
      } else {
        driverPercent = (80 + Math.floor(Math.random() * 11)) / 100;
      }
      const driverGain = payout * driverPercent + tip;
      const platformFee = payout - payout * driverPercent;
      const driverId = after.driverId;
      if (driverId) {
        await admin
          .firestore()
          .collection('drivers')
          .doc(driverId)
          .collection('transactions')
          .doc(orderId)
          .set({
            orderId,
            payout,
            driverGain,
            platformFee,
            tip,
            orderType: 'gain',
            date: admin.firestore.FieldValue.serverTimestamp(),
          });
      }
      await change.after.ref.update({ driverGain, platformFee });
    }
  });

exports.onTipUpdated = functions.firestore
  .document('orders/{orderId}')
  .onUpdate(async (change, ctx) => {
    const beforeTip = parseFloat(change.before.get('tip') || 0);
    const afterTip = parseFloat(change.after.get('tip') || 0);
    if (afterTip <= beforeTip) return;
    const driverId = change.after.get('driverId');
    if (!driverId) return;
    const tokensSnap = await admin
      .firestore()
      .collection('users')
      .doc(driverId)
      .collection('tokens')
      .get();
    const tokens = tokensSnap.docs.map((d) => d.data().token);
    const increment = afterTip - beforeTip;
    const payload = {
      notification: {
        title: 'New tip received',
        body: `You received a tip of $${increment.toFixed(2)}`,
      },
      data: { orderId: ctx.params.orderId, type: 'tip_update' },
    };
    await Promise.all(tokens.map((t) => sendPushNotification(t, payload)));
  });

/*
 * ======================
 * 🔹 Admin Endpoints
 * ======================
 */

exports.verifyDriver = functions.https.onRequest(async (req, res) => {
  const driverId = req.query.driverId || req.body.driverId;
  if (!driverId) {
    res.status(400).send('driverId required');
    return;
  }
  const verified = true;
  await admin.firestore().collection('drivers').doc(driverId).update({ verified });
  res.status(200).send(`Driver ${driverId} verified: ${verified}`);
});

exports.createAdminUser = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    try {
      const { name, email, role, createdBy } = req.body;
      if (!email || !role) {
        return res.status(400).send({ error: 'Missing email or role' });
      }
      const tempPassword =
        Math.random().toString(36).slice(-8) +
        String.fromCharCode(65 + Math.floor(Math.random() * 26)) +
        Math.floor(Math.random() * 10);
      const userRecord = await admin.auth().createUser({
        email,
        displayName: name || '',
        password: tempPassword,
      });
      await admin.firestore().collection('admins').doc(userRecord.uid).set({
        name: name || '',
        email,
        role,
        mustChangePassword: true,
        createdBy: createdBy || 'ops',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await admin.auth().setCustomUserClaims(userRecord.uid, { role });
      return res.status(200).send({ message: 'Admin account created successfully', uid: userRecord.uid, tempPassword });
    } catch (error) {
      console.error('Error creating admin:', error);
      return res.status(500).send({ error: error.message });
    }
  });
});

/*
 * ======================
 * 🔹 Rideshare Functions
 * ======================
 */

// Expose rideshare handlers from rideshare module directly.
exports.createSharedRideGroup = rideshare.createSharedRideGroup;
exports.joinSharedRide = rideshare.joinSharedRide;
exports.dispatchRide = rideshare.dispatchRide;
exports.selectWinningDriver = rideshare.selectWinningDriver;
exports.cleanupExpiredRideOffers = rideshare.cleanupExpiredRideOffers;

/*
 * ======================
 * 🔹 Express API Export
 * ======================
 */

// Export the express app as a single HTTPS function after all routes are defined.
const ridePoolRoutes = require("./ride-pool");
app.use("/pool", ridePoolRoutes);



//Kick drivers offline if no heartbeat for 10 minutes and if new login device is detected
exports.cleanupStaleOnlineDrivers = functions.pubsub
  .schedule("every 1 minutes")
  .timeZone("America/New_York")
  .onRun(async () => {
    const now = admin.firestore.Timestamp.now();
    const tenMinAgo = admin.firestore.Timestamp.fromMillis(
      now.toMillis() - 10 * 60 * 1000
    );

    // 1) Get all online drivers
    const snap = await db.collection("drivers")
      .where("isOnline", "==", true)
      .get();

    if (snap.empty) return null;

    const tasks = snap.docs.map(async (driverDoc) => {
      const driverId = driverDoc.id;
      const data = driverDoc.data() || {};

      const lastHeartbeatAt = data.lastHeartbeatAt; // Timestamp or undefined

      // If missing heartbeat or too old -> candidate
      const heartbeatTooOld =
        !lastHeartbeatAt ||
        (lastHeartbeatAt.toMillis && lastHeartbeatAt.toMillis() < tenMinAgo.toMillis());

      if (!heartbeatTooOld) return;

      // 2) Check if a ride is active for this driver
      // Your app uses drivers/{uid}/current_ride/active
      const activeRideRef = db.collection("drivers")
        .doc(driverId)
        .collection("current_ride")
        .doc("active");

      const activeRideSnap = await activeRideRef.get();

      const hasActiveRide =
        activeRideSnap.exists &&
        (() => {
          const r = activeRideSnap.data() || {};
          const s = (r.status || "").toString();
          // treat accepted / in_progress / with_client etc as active
          return s && !["completed", "cancelled"].includes(s);
        })();

      if (hasActiveRide) {
        // Ride is in progress: MVP decision -> do not force offline
        return;
      }

      // 3) Check if an order is active for this driver (optional but recommended)
      // orders where acceptedBy == driverId and status in accepted/in_progress
      const orderSnap = await db.collection("orders")
        .where("acceptedBy", "==", driverId)
        .where("status", "in", ["accepted", "in_progress"])
        .limit(1)
        .get();

      const hasActiveOrder = !orderSnap.empty;
      if (hasActiveOrder) return;

      // 4) Force offline
      await driverDoc.ref.set({
        isOnline: false,
        isAvailable: false,
        forcedOfflineAt: admin.firestore.FieldValue.serverTimestamp(),
        forcedOfflineReason: "stale_heartbeat_10min",
      }, { merge: true });
    });

    await Promise.allSettled(tasks);
    return null;
  });

exports.api = functions.https.onRequest(app);