const functions = require("firebase-functions/v1");
const { admin, db } = require("./firebase");
const { calculateCommission } = require("./commission");

/* ===========================================================
    UTILS
=========================================================== */

function haversine(lat1, lon1, lat2, lon2) {
  const R = 3958.8; // miles
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* CLEAN VEHICLE TYPE
   VehicleType.comfort → Comfort
   comfortXL          → Comfort XL
   ""                 → Standard
*/
function cleanVehicleType(v) {
  if (!v || String(v).trim() === "") return "Standard";

  let out = String(v);

  if (out.includes(".")) out = out.split(".").pop(); // VehicleType.comfort → comfort
  out = out.replace(/([A-Z])/g, " $1").trim();       // comfortXL → comfort XL

  // Normalize
  out = out.replace(/\s+/g, " ").trim();
  const key = out.toLowerCase();

  const map = {
    "standard": "Standard",
    "comfort": "Comfort",
    "comfort xl": "Comfort XL",
    "electric": "Electric",
    "luxury": "Luxury",
    "black luxury": "Black Luxury",
    // Treat Share Ride as Standard.  Without this mapping, cleanVehicleType
    // would return the raw string "Share Ride", which isn’t handled by
    // canDriverAcceptRide and would prevent offers from being dispatched.
    "share ride": "Standard",
  };

  return map[key] ?? (out.charAt(0).toUpperCase() + out.slice(1));
}

/* Color utils (for Black Luxury) */
function normColor(v) {
  return String(v ?? "").toLowerCase().trim();
}
function isBlackColor(v) {
  const c = normColor(v);
  return c === "black" || c === "noir";
}

/* Seats utils */
function toNumberOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getDriverSeatsTotal(driver) {
  // supports driver.vehicle.seatsTotal or legacy driver.seatsTotal
  return toNumberOrZero(driver?.vehicle?.seatsTotal ?? driver?.seatsTotal ?? 0);
}

function getDriverSeatsAvailable(driver) {
  const total = getDriverSeatsTotal(driver);
  return Math.max(0, total - 1); // 1 seat for driver
}

/* Driver main category (level) */
function getDriverCategory(driver) {
  return cleanVehicleType(driver?.vehicleType ?? driver?.vehicle?.type ?? "Standard");
}

/* ===========================================================
    ELIGIBILITY (DRIVER ↔ RIDE)
=========================================================== */

function canDriverAcceptRide(driver, ride) {
  const requestedCategory = cleanVehicleType(ride?.vehicleType ?? "Standard");

  // If you don't want global lock, remove this:
  if (driver?.verifiedByAdmin === false) return false;

  // Women choice (passenger option)
  if (ride?.womenChoice === true) {
    if (driver?.gender !== "F") return false;
    if (driver?.genderVerified !== true) return false;
  }

  // Pet option (Ride with Pet)
  // If the passenger is travelling with a pet, only drivers who have
  // enabled pet friendly can accept the ride.
  if (ride?.withPet === true) {
    if (driver?.petFriendly !== true) return false;
  }

  // Optional admin allowlist (if present, it restricts)
  const eligible = Array.isArray(driver?.eligibleCategories) ? driver.eligibleCategories : null;
  if (eligible && !eligible.includes(requestedCategory)) return false;

  const seatsTotal = getDriverSeatsTotal(driver);
  const driverCat = getDriverCategory(driver);

  const hasAC = driver?.vehicle?.hasAC === true;
  const isElectric = driver?.vehicle?.isElectric === true;
  const luxuryVerified = driver?.vehicle?.luxuryVerified === true;

  /* ---------------------------------------
     Requested: BLACK LUXURY
  --------------------------------------- */
  if (requestedCategory === "Black Luxury") {
    if (!luxuryVerified) return false;
    if (!isBlackColor(driver?.vehicle?.color)) return false;
    if (driver?.dressCode?.black !== true) return false;
    return true;
  }

  /* ---------------------------------------
     Requested: LUXURY
     (Black Luxury drivers also pass because luxuryVerified true)
  --------------------------------------- */
  if (requestedCategory === "Luxury") {
    return luxuryVerified === true;
  }

  /* ---------------------------------------
     Requested: ELECTRIC
     NEW RULE: any driver can accept Electric IF the car is electric.
  --------------------------------------- */
  if (requestedCategory === "Electric") {
    return isElectric === true;
  }

  /* ---------------------------------------
     Requested: COMFORT XL
     - must be 7+ seats and AC
     - allowed for: Comfort XL, Electric (if electric), Luxury, Black Luxury
  --------------------------------------- */
  if (requestedCategory === "Comfort XL") {
    if (seatsTotal < 7) return false;
    if (!hasAC) return false;

    if (driverCat === "Comfort XL") return true;

    // Electric drivers can take XL only if car is electric (and already seats>=7, AC ok)
    if (driverCat === "Electric" && isElectric) return true;

    // Luxury drivers can take XL regardless of being electric, but still need seats>=7 + AC
    if (driverCat === "Luxury" && luxuryVerified) return true;

    // Black Luxury drivers can take XL (still need seats>=7 + AC)
    if (
      driverCat === "Black Luxury" &&
      luxuryVerified &&
      isBlackColor(driver?.vehicle?.color) &&
      driver?.dressCode?.black === true
    ) return true;

    return false;
  }

  /* ---------------------------------------
     Requested: COMFORT
     - Standard cannot take Comfort (unless admin allowlist explicitly lets it)
     - allowed for: Comfort, Comfort XL, Electric, Luxury, Black Luxury
     - basic seat check >=5
  --------------------------------------- */
  if (requestedCategory === "Comfort") {
    if (seatsTotal < 5) return false;

    if (driverCat === "Comfort") return true;
    if (driverCat === "Comfort XL") return true;
    if (driverCat === "Electric") return true; // (electric car is optional here; Comfort != Electric)
    if (driverCat === "Luxury" && luxuryVerified) return true;
    if (driverCat === "Black Luxury" && luxuryVerified) return true;

    // Standard can't by default
    return false;
  }

  /* ---------------------------------------
     Requested: STANDARD
     - everyone above can take Standard (with seats>=5)
  --------------------------------------- */
  if (requestedCategory === "Standard") {
    if (seatsTotal < 5) return false;

    // Standard / Comfort / XL / Electric / Luxury / Black
    if (driverCat === "Standard") return true;
    if (driverCat === "Comfort") return true;
    if (driverCat === "Comfort XL") return true;
    if (driverCat === "Electric") return true;
    if (driverCat === "Luxury" && luxuryVerified) return true;
    if (driverCat === "Black Luxury" && luxuryVerified) return true;

    return false;
  }

  // Unknown category
  return false;
}

/* ===========================================================
    SHARERIDE: passenger background check
=========================================================== */

async function ensureShareRidePassengerAllowed(userId) {
  if (!userId) return false;
  const userSnap = await db.collection("users").doc(userId).get();
  if (!userSnap.exists) return false;
  const u = userSnap.data() || {};
  return u.shareRideBackgroundCheckApproved === true;
}

/* ===========================================================
          RIDESHARE GROUP LOGIC
=========================================================== */

function isPickupCompatible(group, pickup) {
  const first = group.riders[0];
  const dist = haversine(pickup.lat, pickup.lng, first.pickup.lat, first.pickup.lng);
  return dist <= 3;
}

function isDropoffCompatible(group, dropoff) {
  const last = group.riders[group.riders.length - 1];
  const dist = haversine(last.dropoff.lat, last.dropoff.lng, dropoff.lat, dropoff.lng);
  return dist <= 10;
}

function recomputePrices(group) {
  const count = group.riders.length;
  for (let r of group.riders) {
    if (count === 1) r.adjustedPrice = r.price;
    if (count === 2) r.adjustedPrice = r.price - 5;
    if (count === 3) r.adjustedPrice = r.price - 10;
    if (r.adjustedPrice < 5) r.adjustedPrice = 5;
  }
}

async function findCompatibleGroup(pickup, dropoff) {
  const snap = await db.collection("shared_rides").where("status", "==", "waiting").get();

  for (const doc of snap.docs) {
    const group = doc.data();
    if (group.riders.length >= 3) continue;
    if (!isPickupCompatible(group, pickup)) continue;
    if (!isDropoffCompatible(group, dropoff)) continue;
    return doc;
  }
  return null;
}

/* CREATE NEW SHARED GROUP */
exports.createSharedRideGroup = functions.https.onCall(async (data) => {
  const { rideId, userId, pickupLat, pickupLng, dropoffLat, dropoffLng, price } = data;

  if (!rideId || !userId) {
    throw new functions.https.HttpsError("invalid-argument", "Missing rideId or userId");
  }

  // 🔒 ShareRide requires background check
  const ok = await ensureShareRidePassengerAllowed(userId);
  if (!ok) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "ShareRide requires background check approval"
    );
  }

  const group = {
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    status: "waiting",
    driverId: null,
    riders: [
      {
        rideId,
        userId,
        pickup: { lat: pickupLat, lng: pickupLng },
        dropoff: { lat: dropoffLat, lng: dropoffLng },
        price,
        adjustedPrice: price,
      },
    ],
    shareCount: 1,
  };

  const doc = await db.collection("shared_rides").add(group);
  return { success: true, groupId: doc.id };
});

/* JOIN SHARED RIDE */
exports.joinSharedRide = functions.https.onCall(async (data) => {
  const { rideId, userId, pickupLat, pickupLng, dropoffLat, dropoffLng, price } = data;

  if (!rideId || !userId) {
    throw new functions.https.HttpsError("invalid-argument", "Missing rideId or userId");
  }

  // 🔒 ShareRide requires background check
  const ok = await ensureShareRidePassengerAllowed(userId);
  if (!ok) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "ShareRide requires background check approval"
    );
  }

  const pickup = { lat: pickupLat, lng: pickupLng };
  const dropoff = { lat: dropoffLat, lng: dropoffLng };

  const doc = await findCompatibleGroup(pickup, dropoff);
  if (!doc) return { success: false, reason: "no_group_available" };

  const group = doc.data();

  group.riders.push({
    rideId,
    userId,
    pickup,
    dropoff,
    price,
    adjustedPrice: price,
  });

  recomputePrices(group);
  group.shareCount = group.riders.length;

  await doc.ref.update(group);
  return { success: true, groupId: doc.id };
});

/* ===========================================================
                  RIDE DISPATCHING LOGIC
=========================================================== */

exports.dispatchRide = functions.firestore
  .document("ride_requests/{rideId}")
  .onCreate(async (snap, context) => {
    const ride = snap.data() || {};
    const rideId = context.params.rideId;

    const userId           = ride.userId ?? "";
    const riderName        = ride.riderName ?? "";
    const riderPhone       = ride.riderPhone ?? "";
    const riderEmail       = ride.riderEmail ?? "";

    const pickupAddress    = ride.pickupAddress ?? "";
    const pickupLat        = ride.pickupLat ?? 0;
    const pickupLng        = ride.pickupLng ?? 0;

    const dropoffAddress   = ride.dropoffAddress ?? "";
    const dropoffLat       = ride.dropoffLat ?? 0;
    const dropoffLng       = ride.dropoffLng ?? 0;

    const distanceMiles     = ride.distanceMiles ?? 0;
    const travelTimeMinutes = ride.travelTimeMinutes ?? 0;
    const etaText           = ride.etaText ?? "--";

    const estimatedPrice    = ride.estimatedPrice ?? ride.price ?? 0;

    const paymentMethod     = ride.paymentMethod ?? null;
    const paymentMethodId   = ride.paymentMethodId ?? null;

    const vehicleType = cleanVehicleType(ride.vehicleType ?? "");
    const isShareRide   = ride.isShareRide ?? false;
    const groupId       = ride.groupId ?? null;
    const adjustedPrice = ride.adjustedPrice ?? estimatedPrice;

    const commission = calculateCommission(estimatedPrice);

    const shareCount    = ride.shareCount ?? null;
    const sharePosition = ride.sharePosition ?? null;

    const womenChoice = ride.womenChoice ?? false;

    // Fetch online drivers. We no longer filter directly on isAvailable here
    // because some clients may not set this flag. We'll filter below by
    // treating missing isAvailable as true.
    const driversSnap = await db
      .collection("drivers")
      .where("isOnline", "==", true)
      .get();

    if (driversSnap.empty) {
      console.log("No available drivers.");
      return;
    }

    const candidates = [];

    driversSnap.forEach((doc) => {
      const d = doc.data();
      if (!d.location) return;

      // Skip drivers explicitly marked as unavailable
      // Note: Some clients may not set "isAvailable" at all. We used to treat
      // missing as available and skip only when set to false. However, due
      // to earlier registration code defaulting `isAvailable` to false, this
      // caused all drivers to be skipped. To ensure that drivers are not
      // accidentally excluded, we no longer check `isAvailable` here. Online
      // status (`isOnline`) should be used to determine availability.
      // if (d.isAvailable === false) return;

      // Include pet flag for eligibility checks
      const withPet = ride.withPet ?? false;
      const rideForCheck = { ...ride, vehicleType, womenChoice, withPet };
      if (!canDriverAcceptRide(d, rideForCheck)) return;

      const lat = d.location.latitude;
      const lng = d.location.longitude;
      if (typeof lat !== "number" || typeof lng !== "number") return;

      const dist = haversine(pickupLat, pickupLng, lat, lng);
      candidates.push({ driverId: doc.id, distance: dist });
    });

    if (candidates.length === 0) {
      console.log("No eligible driver candidates.");
      return;
    }

    candidates.sort((a, b) => a.distance - b.distance);

    // keep 7 nearest
    const selected = candidates.slice(0, 7);

    const batch = db.batch();
    const now = admin.firestore.Timestamp.now();
    const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + 15000);

    for (const c of selected) {
      const driverToPickupDistance = c.distance;
      const driverToPickupDuration = Math.round((c.distance / 25) * 60); // 25 mph avg

      const offerId = `${c.driverId}_${rideId}`;

      batch.set(db.collection("ride_offers").doc(offerId), {
        rideId,
        driverId: c.driverId,

        riderName,
        riderPhone,
        riderEmail,

        pickupAddress,
        pickupLat,
        pickupLng,

        dropoffAddress,
        dropoffLat,
        dropoffLng,

        distanceMiles,
        travelTimeMinutes,
        etaText,

        estimatedPrice,
        adjustedPrice,

        driverAmount: commission.driverAmount,
        businessAmount: commission.businessAmount,
        driverPercent: commission.driverPercent,
        businessPercent: commission.businessPercent,

        isShareRide,
        groupId,
        shareCount,
        sharePosition,
        userId,
        paymentMethod,
        paymentMethodId,

        vehicleType,
        womenChoice,

        // Whether the rider is travelling with a pet. This allows the driver
        // app to display pet‑friendly indicator if needed.
        withPet: ride.withPet ?? false,

        driverToPickupDistance,
        driverToPickupDuration,

        distanceToPickup: c.distance,
        createdAt: now,
        expiresAt,
        accepted: false,
        acceptedAt: null,

        isWinner: false,
      });
    }

    await batch.commit();
    console.log(`Created ${selected.length} offers for ride ${rideId}`);
  });


//CANCEL RIDE OFFERS WHEN RIDE IS CANCELLED
exports.onRideRequestCancelled = functions.firestore
  .document('ride_requests/{rideId}')
  .onUpdate(async (change, ctx) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};

    if (before.status === after.status) return null;
    if (after.status !== 'cancelled') return null;

    const rideId = ctx.params.rideId;

    const snap = await db.collection('ride_offers')
      .where('rideId', '==', rideId)
      .get();

    if (snap.empty) return null;

    const batch = db.batch();
    snap.docs.forEach((d) => {
      batch.set(d.ref, {
        cancelled: true,
        cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    });

    await batch.commit();
    return null;
  });



/* ===========================================================
             SELECT WINNING DRIVER
=========================================================== */

exports.selectWinningDriver = functions.firestore
  .document("ride_offers/{offerId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after  = change.after.data() || {};

    if (!before.accepted && after.accepted) {
      const rideId = after.rideId;

      const offersSnap = await db
        .collection("ride_offers")
        .where("rideId", "==", rideId)
        .get();

      const accepted = offersSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((o) => o.accepted);

      if (accepted.length === 0) return;

      accepted.sort((a, b) => a.distanceToPickup - b.distanceToPickup);
      const winner = accepted[0];

      await db.collection("ride_requests").doc(rideId).set(
        {
          status: "accepted",
          driverId: winner.driverId,
          acceptedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const batch = db.batch();
      offersSnap.docs.forEach((doc) => {
        const data = doc.data();
        if (data.driverId === winner.driverId) {
          batch.set(doc.ref, { isWinner: true }, { merge: true });
        } else {
          batch.delete(doc.ref);
        }
      });

      await batch.commit();
    }
  });

/* ===========================================================
             CLEANUP EXPIRED OFFERS
=========================================================== */

exports.cleanupExpiredRideOffers = functions.pubsub
  .schedule("every 1 minutes")
  .onRun(async () => {
    const now = admin.firestore.Timestamp.now();
    const snap = await db.collection("ride_offers").where("expiresAt", "<=", now).get();

    const batch = db.batch();
    snap.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  });

/* ===========================================================
       CALCUL DU GAIN DRIVER LORSQUE LA RIDE SE TERMINE
=========================================================== */

exports.onRideCompleted = functions.firestore
  .document("ride_requests/{rideId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after  = change.after.data() || {};

    if (before.status === "completed" || after.status !== "completed") return;

    const rideId   = context.params.rideId;
    const driverId = after.driverId;

    if (!driverId) {
      console.log("No driverId in ride, skipping.");
      return;
    }

    const baseAmount = after.adjustedPrice ?? after.estimatedPrice ?? after.price ?? 0;

    const offerSnap = await db
      .collection("ride_offers")
      .where("rideId", "==", rideId)
      .where("driverId", "==", driverId)
      .limit(1)
      .get();

    if (offerSnap.empty) {
      console.log("No offer found for driver/ride!");
      return;
    }

    const offer = offerSnap.docs[0].data() || {};

    const driverAmount   = offer.driverAmount ?? 0;
    const businessAmount = offer.businessAmount ?? 0;

    const tip = parseFloat(after.tip || 0);

    let driverGain = 0;
    let platformFee = 0;

    if (after.driverGain !== undefined && after.driverGain !== null && !isNaN(after.driverGain)) {
      driverGain = parseFloat(after.driverGain) + tip;
    }
    if (after.platformFee !== undefined && after.platformFee !== null && !isNaN(after.platformFee)) {
      platformFee = parseFloat(after.platformFee);
    }

    if (driverGain === 0) driverGain = parseFloat(driverAmount) + tip;
    if (platformFee === 0) platformFee = parseFloat(businessAmount);

    console.log("Computed ride payout:", {
      rideId,
      driverId,
      baseAmount,
      driverAmount,
      tip,
      driverGain,
      platformFee,
    });

    await db
      .collection("drivers")
      .doc(driverId)
      .collection("transactions")
      .doc(rideId)
      .set({
        rideId,
        orderType: "gain",
        type: "ride",
        date: admin.firestore.FieldValue.serverTimestamp(),
        baseAmount,
        tip,
        driverGain,
        platformFee,
      });

    await db.collection("ride_requests").doc(rideId).set(
      {
        payoutCalculated: true,
        driverGain,
        platformFee,
        tip,
        payoutAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });