/*
 * Backend NightShip : Firestore + FCM + Twilio + Stripe
 */

const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const twilio = require('twilio');
const Stripe = require('stripe');

admin.initializeApp();

// =======================
// 🔹 CONFIG
// =======================
const twilioAccountSid = functions.config().twilio?.account_sid;
const twilioAuthToken  = functions.config().twilio?.auth_token;
const twilioFrom       = functions.config().twilio?.from;
const twilioClient     = twilio(twilioAccountSid, twilioAuthToken);

const stripeSecret = functions.config().stripe?.secret_key;
const stripe = stripeSecret ? Stripe(stripeSecret) : null;

// =======================
// 🔹 STRIPE - TEST
// =======================
exports.testStripe = functions.https.onRequest((req, res) => {
  if (!stripeSecret) {
    res.status(500).send("❌ Stripe key missing. Configure with: firebase functions:config:set stripe.secret_key=sk_test_xxx");
  } else {
    res.send("✅ Stripe key loaded successfully!");
  }
});

// =======================
// 🔹 STRIPE - CUSTOMER
// =======================
exports.createStripeCustomer = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).send("Stripe not configured ❌");

    const { email, name, uid } = req.body;
    if (!email || !uid) return res.status(400).send("Missing email or uid");

    const customer = await stripe.customers.create({
      email,
      name: name || "NightShip User",
    });

    await admin.firestore().collection("senders").doc(uid).set({
      stripeCustomerId: customer.id,
    }, { merge: true });

    res.status(200).send({ customerId: customer.id });
  } catch (error) {
    console.error("Stripe createCustomer error:", error);
    res.status(500).send({ error: error.message });
  }
});

// =======================
// 🔹 STRIPE - PAYMENT METHOD
// =======================
exports.addPaymentMethod = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).send("Stripe not configured ❌");

    const { uid, paymentMethodId } = req.body;
    if (!uid || !paymentMethodId) {
      return res.status(400).send("Missing uid or paymentMethodId");
    }

    // 🔹 Récupère le customerId depuis Firestore
    const userDoc = await admin.firestore().collection("senders").doc(uid).get();
    if (!userDoc.exists) return res.status(404).send("Sender not found");
    const { stripeCustomerId } = userDoc.data();
    if (!stripeCustomerId) return res.status(400).send("User has no customerId");

    // 🔹 Attache la carte au customer Stripe
    await stripe.paymentMethods.attach(paymentMethodId, { customer: stripeCustomerId });

    // 🔹 Mettre cette carte comme default
    await stripe.customers.update(stripeCustomerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });

    // 🔹 Récupère infos détaillées de la carte
    const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
    const cardInfo = pm.card;

    // 🔹 Sauvegarde dans Firestore sous `senders/{uid}/cards/{paymentMethodId}`
    await admin.firestore()
      .collection("senders").doc(uid)
      .collection("cards").doc(paymentMethodId)
      .set({
        brand: cardInfo.brand,
        last4: cardInfo.last4,
        expMonth: cardInfo.exp_month,
        expYear: cardInfo.exp_year,
        isDefault: true,
        addedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

    // 🔹 Sauvegarde aussi la carte par défaut dans le doc principal (facultatif)
    await admin.firestore().collection("senders").doc(uid).set({
      stripePaymentMethodId: paymentMethodId,
    }, { merge: true });

    res.status(200).send({
      success: true,
      paymentMethodId,
      card: {
        brand: cardInfo.brand,
        last4: cardInfo.last4,
        expMonth: cardInfo.exp_month,
        expYear: cardInfo.exp_year,
      },
    });
  } catch (error) {
    console.error("Stripe addPaymentMethod error:", error);
    res.status(500).send({ error: error.message });
  }
});


// =======================
// 🔹 STRIPE - PAYMENT INTENT (HOLD)
// =======================
exports.createPaymentIntent = functions.https.onRequest(async (req, res) => {
  try {
    if (!stripe) return res.status(500).send("Stripe not configured ❌");

    const { amount, currency, uid } = req.body;
    if (!amount || !currency || !uid) {
      return res.status(400).send("Missing parameters");
    }

    const userDoc = await admin.firestore().collection("senders").doc(uid).get();
    if (!userDoc.exists) return res.status(404).send("User not found");

    const { stripeCustomerId, stripePaymentMethodId } = userDoc.data();
    if (!stripeCustomerId || !stripePaymentMethodId) {
      return res.status(400).send("User has no payment method on file");
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency,
      customer: stripeCustomerId,
      payment_method: stripePaymentMethodId,
      confirm: true,
      capture_method: "manual",
    });

    res.status(200).send({
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status,
    });
  } catch (error) {
    console.error("Stripe error:", error);
    res.status(500).send({ error: error.message });
  }
});

// =======================
// 🔹 STRIPE - CAPTURE PAYMENT
// =======================
exports.capturePayment = functions.https.onRequest(async (req, res) => {
  try {
    const { paymentIntentId } = req.body;
    if (!paymentIntentId) return res.status(400).send("Missing paymentIntentId");

    const intent = await stripe.paymentIntents.capture(paymentIntentId);
    res.status(200).send({ status: intent.status });
  } catch (error) {
    console.error("Stripe capture error:", error);
    res.status(500).send({ error: error.message });
  }
});

// =======================
// 🔹 STRIPE - CANCEL PAYMENT
// =======================
exports.cancelPayment = functions.https.onRequest(async (req, res) => {
  try {
    const { paymentIntentId } = req.body;
    if (!paymentIntentId) return res.status(400).send("Missing paymentIntentId");

    const intent = await stripe.paymentIntents.cancel(paymentIntentId);
    res.status(200).send({ status: intent.status });
  } catch (error) {
    console.error("Stripe cancel error:", error);
    res.status(500).send({ error: error.message });
  }
});

// =======================
// 🔹 PUSH NOTIFICATIONS FCM
// =======================
async function sendPushNotification(token, payload) {
  try {
    await admin.messaging().send({ token, ...payload });
  } catch (err) {
    console.error('FCM error', err);
  }
}

// =======================
// 🔹 FIRESTORE TRIGGERS - ORDERS
// =======================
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
    const after  = change.after.data();
    const orderId = ctx.params.orderId;

    if (before.status === 'pending' && after.status === 'accepted') {
      const driverName  = after.driverName || 'Your driver';
      const pickupCode  = after.pickupCode  || '';
      const senderUid   = after.senderId;
      const senderPhone = after.senderPhone;

      if (senderUid) {
        const tokensSnap = await admin.firestore()
          .collection('users').doc(senderUid)
          .collection('tokens').get();
        const tokens = tokensSnap.docs.map(d => d.data().token);
        const payload = {
          notification: {
            title: 'Your driver is on the way',
            body: `${driverName} accepted your order. Code: ${pickupCode}`,
          },
          data: { orderId, type: 'order_accepted' },
        };
        await Promise.all(tokens.map(t => sendPushNotification(t, payload)));
      }

      if (twilioFrom && senderPhone) {
        try {
          await twilioClient.messages.create({
            from: twilioFrom,
            to:   senderPhone,
            body: `Your driver ${driverName} is on the way. Pickup code: ${pickupCode}`,
          });
        } catch (err) {
          console.error('Twilio SMS error', err);
        }
      }
    }

    if (before.status !== 'completed' && after.status === 'completed') {
      const payout = parseFloat(after.payout || 0);
      const tip    = parseFloat(after.tip    || 0);
      let driverPercent;
      if (payout < 15) {
        driverPercent = 0.9;
      } else if (payout >= 60) {
        driverPercent = 0.8;
      } else {
        driverPercent = (80 + Math.floor(Math.random() * 11)) / 100;
      }
      const driverGain  = payout * driverPercent + tip;
      const platformFee = payout - payout * driverPercent;
      const driverId    = after.driverId;

      if (driverId) {
        await admin.firestore()
          .collection('drivers').doc(driverId)
          .collection('transactions').doc(orderId)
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

// =======================
// 🔹 FIRESTORE TRIGGER - TIPS
// =======================
exports.onTipUpdated = functions.firestore
  .document('orders/{orderId}')
  .onUpdate(async (change, ctx) => {
    const beforeTip = parseFloat(change.before.get('tip') || 0);
    const afterTip  = parseFloat(change.after.get('tip')  || 0);
    if (afterTip <= beforeTip) return;
    const driverId = change.after.get('driverId');
    if (!driverId) return;

    const tokensSnap = await admin.firestore()
      .collection('users').doc(driverId)
      .collection('tokens').get();
    const tokens = tokensSnap.docs.map(d => d.data().token);
    const increment = afterTip - beforeTip;

    const payload = {
      notification: {
        title: 'New tip received',
        body: `You received a tip of $${increment.toFixed(2)}`,
      },
      data: { orderId: ctx.params.orderId, type: 'tip_update' },
    };
    await Promise.all(tokens.map(t => sendPushNotification(t, payload)));
  });

// =======================
// 🔹 TWILIO - SMS
// =======================
exports.sendSms = functions.https.onRequest(async (req, res) => {
  if (!twilioFrom || !twilioAccountSid || !twilioAuthToken) {
    res.status(500).send('Twilio not configured');
    return;
  }
  const to      = req.query.to      || req.body.to;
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

// =======================
// 🔹 ADMIN - VERIFY DRIVER
// =======================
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
