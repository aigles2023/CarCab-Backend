/**
 CarCab
 */

const { admin, db } = require("./firebase");
const express = require("express");
const router = express.Router();

/* -------------------------------------------------------
   🔹 (LEGACY) OHIO CITIES LIST – plus utilisé pour bloquer
   la création de ride, mais gardé si tu veux t’en servir
   ailleurs plus tard.
 ------------------------------------------------------- */

const OHIO_CITIES = [
  "columbus", "cleveland", "cincinnati", "toledo",
  "akron", "dayton", "youngstown", "lorain",
  "hamilton", "springfield", "kenton"
];

function validateOhioCity(city) {
  if (!city) return false;
  return OHIO_CITIES.includes(city.trim().toLowerCase());
}

/* -------------------------------------------------------
   🔹 DRIVER POSTS A RIDE
   (nouveau format + compat legacy)
 ------------------------------------------------------- */

router.post("/driver/postRide", async (req, res) => {
  try {
    let {
      // legacy fields
      driverId,
      from,
      to,
      date,
      seats,
      carType,

      // new fields (adresse complète + coords)
      fromAddress,
      fromCity,
      fromState,
      fromLat,
      fromLng,
      refCity,

      toCity,
      toState,
      toLat,
      toLng,

      pricePerPax,
      priceGroup,
      departureTime, // ex: "07:30 PM"
    } = req.body;

    // ---- validations de base ----
    if (!driverId) {
      return res.status(400).json({ error: "driverId is required" });
    }
    if (!date) {
      return res.status(400).json({ error: "date is required" });
    }
    if (!seats) {
      return res.status(400).json({ error: "seats is required" });
    }

    // seats en nombre
    const seatsNumber = Number(seats);
    if (Number.isNaN(seatsNumber) || seatsNumber <= 0) {
      return res.status(400).json({ error: "seats must be a positive number" });
    }

    // On détecte si on est en nouveau format ou ancien
    const hasNewPickup =
      fromCity && fromState && fromLat !== undefined && fromLng !== undefined;
    const hasNewDrop =
      toCity && toState && toLat !== undefined && toLng !== undefined;
    const hasLegacy = from && to;

    if (!hasNewPickup || !hasNewDrop) {
      // si le nouveau format n’est pas complet, on essaye l’ancien
      if (!hasLegacy) {
        return res
          .status(400)
          .json({ error: "Missing required fields for pickup/dropoff" });
      }
    }

    // ---------- Normalisation + validation Ohio ----------

    let normalizedFromCity = null;
    let normalizedToCity = null;
    let normalizedFromState = null;
    let normalizedToState = null;

    let fromLocation = {};
    let toLocation = {};

    if (hasNewPickup && hasNewDrop) {
      // Nouveau format : on s’appuie sur city/state/lat/lng
      normalizedFromCity = String(fromCity).trim().toLowerCase();
      normalizedToCity = String(toCity).trim().toLowerCase();
      normalizedFromState = String(fromState).trim().toUpperCase();
      normalizedToState = String(toState).trim().toUpperCase();

      // 🔒 seule contrainte : état = OH
      if (normalizedFromState !== "OH" || normalizedToState !== "OH") {
        return res.status(400).json({
          error: "Pickup and dropoff must be in Ohio (state OH)",
        });
      }

      fromLocation = {
        fromAddress: fromAddress || null,
        fromCity: normalizedFromCity,
        fromState: normalizedFromState,
        fromLat: Number(fromLat),
        fromLng: Number(fromLng),
      };

      toLocation = {
        toCity: normalizedToCity,
        toState: normalizedToState,
        toLat: Number(toLat),
        toLng: Number(toLng),
      };

      // Pour compatibilité avec /search, on garde aussi `from` et `to`
      from = normalizedFromCity;
      to = normalizedToCity;
    } else if (hasLegacy) {
      // Ancien format : seulement city (avec l’ancienne fonction)
      from = from.trim().toLowerCase();
      to = to.trim().toLowerCase();

      // On garde cette sécurité pour les vieux clients
      if (!validateOhioCity(from) || !validateOhioCity(to)) {
        return res.status(400).json({
          error: "Pickup and dropoff must be in Ohio (legacy city check)",
        });
      }

      normalizedFromCity = from;
      normalizedToCity = to;
    } else {
      return res
        .status(400)
        .json({ error: "Invalid ride payload (no valid pickup/dropoff)" });
    }

    // ---------- Fetch driver profile ----------
const driverSnap = await db
  .collection("drivers")
  .doc(driverId)
  .get();

if (!driverSnap.exists) {
  return res.status(404).json({ error: "Driver profile not found" });
}

const driver = driverSnap.data();

const driverSnapshot = {
  fullName: driver.fullName || null,
  photoUrl: driver.photoUrl || null,
  rating: driver.rating || null,
  ratingsCount: driver.ratingsCount || 0,
  vehicle: driver.vehicle
    ? {
        make: driver.vehicle.make || null,
        model: driver.vehicle.model || null,
        color: driver.vehicle.color || null,
        year: driver.vehicle.year || null,
      }
    : null,
};


    // ---------- Création Firestore ----------

    const rideRef = db.collection("pool-rides-byDriver").doc();

    const rideDoc = {
      rideId: rideRef.id,
      driverId,

       driverSnapshot,
       
      // champs legacy pour /search
      from,
      to,
      // date et status
      date: String(date),
      seats: seatsNumber,
      seatsAvailable: seatsNumber,
      carType: carType || "standard",
      status: "open",
      passengers: [],
      createdAt: admin.firestore.FieldValue.serverTimestamp(),

      // nouveau modèle enrichi
      ...fromLocation,
      ...toLocation,
      refCity: refCity ? String(refCity).trim().toLowerCase() : null,
      pricePerPax:
        pricePerPax !== undefined && pricePerPax !== null
          ? Number(pricePerPax)
          : null,
      priceGroup:
        priceGroup !== undefined && priceGroup !== null
          ? Number(priceGroup)
          : null,
      departureTime: departureTime || null, // ex: "07:30 PM"
    };

    await rideRef.set(rideDoc);

    return res.json({ success: true, rideId: rideRef.id });
  } catch (err) {
    console.error("postRide error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 PASSENGER SEARCHES FOR RIDES
   GET /pool/search?from=&to=&date=&pax=
   (toujours compatible avec `from/to` simples)
 ------------------------------------------------------- */

router.get("/search", async (req, res) => {
  try {
    let { from, to, date, pax } = req.query;

    if (!from || !to || !date) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    pax = Number(pax || 1);

    // on normalise juste la city (ex: "Columbus, OH" → "columbus")
    from = String(from).split(",")[0].trim().toLowerCase();
    to = String(to).split(",")[0].trim().toLowerCase();

    // ⚠️ IMPORTANT : on NE bloque plus avec validateOhioCity ici,
    // car les rides sont déjà filtrées côté création (state = OH)
    // if (!validateOhioCity(from) || !validateOhioCity(to)) { ... }

    const snap = await db
      .collection("pool-rides-byDriver")
      .where("from", "==", from)
      .where("to", "==", to)
      .where("date", "==", String(date))
      .where("status", "==", "open")
      .get();

    const results = [];
    snap.forEach((doc) => {
      const ride = doc.data();
      if (ride.seatsAvailable >= pax) results.push(ride);
    });

    return res.json({ results });
  } catch (err) {
    console.error("search error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 PASSENGER POSTS A RIDE REQUEST
   (inchangé pour l’instant – on adaptera plus tard
    pour accepter aussi city/state via Places si besoin)
 ------------------------------------------------------- */

router.post("/passenger/requestRide", async (req, res) => {
  try {
    let { uid, from, to, date, pax } = req.body;

    if (!uid || !from || !to || !date || !pax) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    from = from.trim().toLowerCase();
    to = to.trim().toLowerCase();

    if (!validateOhioCity(from) || !validateOhioCity(to)) {
      return res.status(400).json({ error: "Location must be inside Ohio" });
    }

    const reqRef = db.collection("pool_requests").doc();

    await reqRef.set({
      requestId: reqRef.id,
      passengerId: uid,
      from,
      to,
      date: String(date),
      pax: Number(pax),
      status: "waiting",
      rideId: null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({ success: true, requestId: reqRef.id });
  } catch (err) {
    console.error("requestRide error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 DRIVER ACCEPTS A PASSENGER REQUEST
 ------------------------------------------------------- */

router.post("/driver/acceptRequest", async (req, res) => {
  try {
    const { driverId, rideId, requestId } = req.body;

    if (!driverId || !rideId || !requestId) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const rideRef = db.collection("pool-rides-byDriver").doc(rideId);
    const rideSnap = await rideRef.get();

    if (!rideSnap.exists) return res.status(404).json({ error: "Ride not found" });

    const ride = rideSnap.data();

    if (ride.status !== "open") {
      return res.status(400).json({ error: "Ride not open" });
    }

    const reqRef = db.collection("pool_requests").doc(requestId);
    const reqSnap = await reqRef.get();

    if (!reqSnap.exists) return res.status(404).json({ error: "Request not found" });

    const request = reqSnap.data();

    if (ride.seatsAvailable < request.pax) {
      return res.status(400).json({ error: "Not enough seats available" });
    }

    const newSeats = Math.max(0, ride.seatsAvailable - request.pax);

   await rideRef.update({
    seatsAvailable: newSeats,
    passengers: admin.firestore.FieldValue.arrayUnion({
      passengerId: request.passengerId,
      pax: request.pax,
      requestId,
    }),
    passengerIds: admin.firestore.FieldValue.arrayUnion(
      request.passengerId
    ),
});


    await reqRef.update({ status: "accepted", rideId });

    return res.json({ success: true });
  } catch (err) {
    console.error("acceptRequest error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 DRIVER FETCHES HIS OWN POSTED RIDES
   GET /pool/driver/myRides?driverId=xxx
 ------------------------------------------------------- */

router.get("/driver/myRides", async (req, res) => {
  try {
    const { driverId } = req.query;

    if (!driverId) return res.status(400).json({ error: "driverId required" });

    const snap = await db
      .collection("pool-rides-byDriver")
      .where("driverId", "==", driverId)
      .orderBy("createdAt", "desc")
      .get();

    const rides = snap.docs.map((d) => d.data());

    return res.json({ rides });
  } catch (err) {
    console.error("myRides error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 DRIVER FETCHES AVAILABLE PASSENGER REQUESTS
   GET /pool/driver/availableRequests
 ------------------------------------------------------- */

router.get("/driver/availableRequests", async (req, res) => {
  try {
    const snap = await db
      .collection("pool_requests")
      .where("status", "==", "waiting")
      .orderBy("createdAt", "desc")
      .get();

    const requests = snap.docs.map((d) => d.data());

    return res.json({ requests });
  } catch (err) {
    console.error("availableRequests error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 DRIVER CANCELS A RIDE
   POST /pool/driver/cancelRide
 ------------------------------------------------------- */

router.post("/driver/cancelRide", async (req, res) => {
  try {
    const { rideId } = req.body;

    if (!rideId) return res.status(400).json({ error: "rideId required" });

    await db.collection("pool-rides-byDriver").doc(rideId).update({
      status: "cancelled",
    });

    return res.json({ success: true });
  } catch (err) {
    console.error("cancelRide error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 PASSENGER – LIST ALL AVAILABLE RIDES
   GET /pool/rides?state=OH
 ------------------------------------------------------- */
router.get("/rides", async (req, res) => {
  try {
    let { state, date } = req.query;
    state = state ? String(state).toUpperCase() : "OH";

    let query = db
      .collection("pool-rides-byDriver")
      .where("status", "==", "open")
      .where("fromState", "==", state);

    // 🆕 Filtre optionnel par date
    if (date) {
      query = query.where("date", "==", String(date));
    }

    const snap = await query.get();

    // 🆕 Tri logique côté passager
    const rides = snap.docs
      .map((d) => d.data())
      .sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        return (a.departureTime || "").localeCompare(b.departureTime || "");
      });

    return res.json({ rides });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 PASSENGER CREATES A POOL (Schedule a pool)
   POST /pool/passenger/createPool
 ------------------------------------------------------- */

router.post("/passenger/createPool", async (req, res) => {
  try {
    let {
      uid,
      fromCity,
      fromState,
      toCity,
      toState,
      date,
      pax,
      notes
    } = req.body;

    if (
      !uid ||
      !fromCity ||
      !fromState ||
      !toCity ||
      !toState ||
      !date ||
      !pax
    ) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    // Normalisation
    fromCity = String(fromCity).trim().toLowerCase();
    toCity = String(toCity).trim().toLowerCase();
    fromState = String(fromState).trim().toUpperCase();
    toState = String(toState).trim().toUpperCase();

    // 🔒 Contrainte unique : ÉTAT = OH
    if (fromState !== "OH" || toState !== "OH") {
      return res.status(400).json({
        error: "Pickup and dropoff must be in Ohio (state OH)",
      });
    }

    const poolRef = db.collection("pool-rides-byRider").doc();

    const poolDoc = {
      poolId: poolRef.id,
      passengerId: uid,
      // expose uid under multiple names for compatibility with older clients
      passengerUid: uid,
      senderUid: uid,

      fromCity,
      fromState,
      toCity,
      toState,

      // compat legacy (utile pour UI existante)
      from: fromCity,
      to: toCity,

      date: String(date),
      pax: Number(pax),

      status: "waiting", // waiting | proposed | matched | cancelled
      driverId: null,
      rideId: null,

      notes: notes || null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await poolRef.set(poolDoc);

    return res.json({
      success: true,
      poolId: poolRef.id,
    });
  } catch (err) {
    console.error("createPool error:", err);
    return res.status(500).json({ error: err.message });
  }
});


/* -------------------------------------------------------
   🔹 PASSENGER FETCHES HIS OWN POOLS
   GET /pool/passenger/myPools?uid=xxx
 ------------------------------------------------------- */
router.get("/passenger/myPools", async (req, res) => {
  try {
    const { uid } = req.query;

    if (!uid) {
      return res.status(400).json({ error: "uid is required" });
    }

    const snap = await db
      .collection("pool-rides-byRider")
      .where("passengerId", "==", uid)
      .orderBy("createdAt", "desc")
      .get();

    const pools = snap.docs.map(doc => doc.data());

    return res.json({ pools });
  } catch (err) {
    console.error("myPools error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------------------
   🔹 PASSENGER FETCHES HIS BOOKED RIDES
   GET /pool/passenger/myBookings?uid=xxx
 ------------------------------------------------------- */
router.get("/passenger/myBookings", async (req, res) => {
  try {
    const { uid } = req.query;

    if (!uid) {
      return res.status(400).json({ error: "uid is required" });
    }

    // ✅ SOURCE DE VÉRITÉ = pool_bookings
    const snap = await db
      .collection("pool_bookings")
      .where("passengerId", "==", uid)
      .get();

    const bookings = [];
    for (const d of snap.docs) {
      const b = d.data();
      // Fetch driver snapshot
      const driverId = b.driverId;
      if (driverId) {
        try {
          const driverSnap = await db.collection("drivers").doc(driverId).get();
          if (driverSnap.exists) {
            const driver = driverSnap.data();
            b.driverSnapshot = {
              fullName: driver.fullName || null,
              photoUrl: driver.photoUrl || null,
              rating: driver.rating || null,
              ratingsCount: driver.ratingsCount || 0,
              vehicle: driver.vehicle
                ? {
                    make: driver.vehicle.make || null,
                    model: driver.vehicle.model || null,
                    color: driver.vehicle.color || null,
                    year: driver.vehicle.year || null,
                  }
                : null,
            };
          }
        } catch (e) {
          console.error("Error fetching driver snapshot", e);
        }
      }
      bookings.push(b);
    }
    // ✅ tri local (évite d’avoir à créer un index Firestore)
    bookings.sort((a, b) => {
      const aSec = a.createdAt?._seconds ?? a.createdAt?.seconds ?? 0;
      const bSec = b.createdAt?._seconds ?? b.createdAt?.seconds ?? 0;
      return bSec - aSec;
    });

    return res.json({ bookings });
  } catch (err) {
    console.error("myBookings error:", err);
    return res.status(500).json({ error: err.message });
  }
});




/* -------------------------------------------------------
   🔹 DRIVER FETCHES PASSENGER POOLS
   GET /pool/driver/availablePassengerPools
 ------------------------------------------------------- */

router.get("/driver/availablePassengerPools", async (req, res) => {
  try {
    const snap = await db
      .collection("pool-rides-byRider")
      .where("status", "==", "waiting")
      .orderBy("createdAt", "desc")
      .get();

    const docs = snap.docs;
    // We build pools one by one to enrich each with passenger info.
    const pools = [];
    for (const doc of docs) {
      const p = doc.data();
      // Normalise passenger uid field names for compatibility
      const uid = p.passengerId || p.senderUid || p.passengerUid;
      if (uid) {
        try {
          const userSnap = await db.collection("senders").doc(uid).get();
          if (userSnap.exists) {
            const u = userSnap.data();
            // Attach a senderSnapshot similar to driverSnapshot for client display
            p.senderSnapshot = {
              fullName: u.fullName || null,
              photoUrl: u.photoUrl || null,
            };
          }
        } catch (e) {
          console.error("Error fetching senderSnapshot", e);
        }
      }
      // Expose uid for client compatibility
      if (!p.senderUid) p.senderUid = uid;
      if (!p.passengerUid) p.passengerUid = uid;
      pools.push(p);
    }
    return res.json({ pools });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


/* -------------------------------------------------------
   🔹 EXPORT ROUTER
 ------------------------------------------------------- */


/* =======================================================
   🆕 PASSENGER CREATES A BOOKING (payment authorized)
   POST /pool/passenger/createBooking
 ======================================================= */
router.post("/passenger/createBooking", async (req, res) => {
  try {
    const {
      passengerId,
      rideId,
      pax,
      pickupAddress,
      paymentIntentId,
      paymentMethod
    } = req.body;

    if (!passengerId || !rideId || !pax || !paymentIntentId) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const rideRef = db.collection("pool-rides-byDriver").doc(rideId);
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) {
      return res.status(404).json({ error: "Ride not found" });
    }

    const ride = rideSnap.data();

    const bookingRef = db.collection("pool_bookings").doc();

    const bookingDoc = {
      bookingId: bookingRef.id,
      passengerId,
      driverId: ride.driverId,
      rideId,

      pax: Number(pax),
      pickupAddress: pickupAddress || null,

      from: ride.from,
      to: ride.to,
      fromCity: ride.fromCity || null,
      fromState: ride.fromState || null,
      toCity: ride.toCity || null,
      toState: ride.toState || null,
      date: ride.date,
      departureTime: ride.departureTime || null,

      pricePerPax: ride.pricePerPax || null,
      totalAmount:
        ride.pricePerPax && pax ? Number(ride.pricePerPax) * Number(pax) : null,

      paymentIntentId,
      paymentMethod: paymentMethod || null,

      bookingStatus: "pending", // pending | accepted | rejected | cancelled | completed
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await bookingRef.set(bookingDoc);

    return res.json({ success: true, bookingId: bookingRef.id });
  } catch (err) {
    console.error("createBooking error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* =======================================================
   🆕 DRIVER RESPONDS TO BOOKING
   POST /pool/driver/respondBooking
 ======================================================= */
router.post("/driver/respondBooking", async (req, res) => {
  try {
    const { driverId, bookingId, action } = req.body;

    const bookingRef = db.collection("pool_bookings").doc(bookingId);
    const snap = await bookingRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Booking not found" });

    const booking = snap.data();
    if (booking.driverId !== driverId) {
      return res.status(403).json({ error: "Not allowed" });
    }

    if (action === "accept") {
      await bookingRef.update({
        bookingStatus: "accepted",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return res.json({ success: true });
    }

    if (action === "reject") {
      await bookingRef.update({
        bookingStatus: "rejected",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return res.json({ success: true });
    }

    return res.status(400).json({ error: "Invalid action" });
  } catch (err) {
    console.error("respondBooking error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/* =======================================================
   🆕 PASSENGER CANCELS A BOOKING
   POST /pool/passenger/cancelBooking
 ======================================================= */
router.post("/passenger/cancelBooking", async (req, res) => {
  try {
    const { passengerId, bookingId } = req.body;

    const bookingRef = db.collection("pool_bookings").doc(bookingId);
    const snap = await bookingRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Booking not found" });

    const booking = snap.data();
    if (booking.passengerId !== passengerId) {
      return res.status(403).json({ error: "Not allowed" });
    }

    await bookingRef.update({
      bookingStatus: "cancelled",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({ success: true });
  } catch (err) {
    console.error("cancelBooking error:", err);
    return res.status(500).json({ error: err.message });
  }
});


module.exports = router;