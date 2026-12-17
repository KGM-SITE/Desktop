const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { defineSecret, defineString } = require("firebase-functions/params");
const { HttpsError, onCall } = require("firebase-functions/v2/https");
const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");

initializeApp();

const auth = getAuth();
const db = getFirestore();
const deliveryFeeKwd = 300;
const allowedProductSizes = new Set(["S", "M", "L", "XL", "XXL", "3XL", "4XL"]);
const allowedRoles = new Set(["shopper", "staff", "store", "driver", "security", "hr", "finance", "admin"]);
const paypalClientId = defineSecret("PAYPAL_CLIENT_ID");
const paypalClientSecret = defineSecret("PAYPAL_CLIENT_SECRET");
const ownerSetupCode = defineSecret("OWNER_SETUP_CODE");
const paypalMode = defineString("PAYPAL_MODE", { default: "sandbox" });

async function requireRole(request, requiredRole) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }

  const profile = await db.collection("users").doc(request.auth.uid).get();
  if (!profile.exists || profile.data().role !== requiredRole) {
    throw new HttpsError("permission-denied", "You do not have permission to perform this action.");
  }
}

function validateRole(role) {
  if (typeof role !== "string" || !allowedRoles.has(role)) {
    throw new HttpsError("invalid-argument", "Choose a valid account permission.");
  }
}

exports.claimInitialAdmin = onCall({
  enforceAppCheck: true,
  secrets: [ownerSetupCode]
}, async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Create or sign in to your owner account first.");
  }
  const suppliedCode = typeof request.data?.setupCode === "string" ? request.data.setupCode : "";
  const configuredCode = ownerSetupCode.value();
  const suppliedBuffer = Buffer.from(suppliedCode);
  const configuredBuffer = Buffer.from(configuredCode);
  if (configuredBuffer.length < 32 || suppliedBuffer.length !== configuredBuffer.length ||
      !timingSafeEqual(suppliedBuffer, configuredBuffer)) {
    throw new HttpsError("permission-denied", "The owner setup code is invalid.");
  }

  const user = await auth.getUser(request.auth.uid);
  if (!user.email) {
    throw new HttpsError("failed-precondition", "The owner account must have an email address.");
  }
  const profileRef = db.collection("users").doc(user.uid);
  const adminControlRef = db.collection("settings").doc("adminControl");
  await db.runTransaction(async transaction => {
    const [profile, adminControl, admins] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(adminControlRef),
      transaction.get(db.collection("users").where("role", "==", "admin").limit(1))
    ]);
    if (profile.exists || adminControl.exists || !admins.empty) {
      throw new HttpsError("failed-precondition", "Owner setup has already been completed.");
    }
    transaction.create(profileRef, {
      uid: user.uid,
      email: user.email.toLowerCase(),
      role: "admin",
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(adminControlRef, {
      adminCount: 1,
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { uid: user.uid, email: user.email, role: "admin" };
});

exports.createAccount = onCall(async request => {
  await requireRole(request, "admin");

  const email = typeof request.data?.email === "string" ? request.data.email.trim().toLowerCase() : "";
  const role = request.data?.role;
  validateRole(role);
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("invalid-argument", "Enter a valid email address.");
  }

  let user;
  try {
    user = await auth.createUser({
      email,
      password: require("node:crypto").randomBytes(32).toString("base64url"),
      emailVerified: false
    });
    const passwordSetupLink = await auth.generatePasswordResetLink(email);
    const userRef = db.collection("users").doc(user.uid);
    const adminControlRef = db.collection("settings").doc("adminControl");
    await db.runTransaction(async transaction => {
      if (role === "admin") {
        const adminControl = await transaction.get(adminControlRef);
        const adminCount = adminControl.data()?.adminCount;
        if (!adminControl.exists || !Number.isInteger(adminCount) || adminCount < 1) {
          throw new HttpsError("failed-precondition", "Admin permissions are not initialized correctly.");
        }
        transaction.update(adminControlRef, { adminCount: adminCount + 1 });
      }
      transaction.create(userRef, {
        uid: user.uid,
        email,
        role,
        createdAt: FieldValue.serverTimestamp()
      });
    });
    return { uid: user.uid, email, role, passwordSetupLink };
  } catch (error) {
    if (user) {
      try {
        await auth.deleteUser(user.uid);
      } catch (cleanupError) {
        console.error("Account setup failed and the new authentication account could not be removed.", cleanupError);
        throw new HttpsError("internal", "Account setup failed and requires administrator attention.");
      }
    }
    if (error instanceof HttpsError) throw error;
    if (error.code === "auth/email-already-exists") {
      throw new HttpsError("already-exists", "An account already exists for that email.");
    }
    console.error("Account creation failed.", error);
    throw new HttpsError("internal", "The account could not be created.");
  }
});

exports.listManagedAccounts = onCall(async request => {
  await requireRole(request, "admin");

  const accounts = await db.collection("users")
    .where("role", "in", ["staff", "store", "driver", "security", "hr", "finance", "admin"])
    .limit(100)
    .get();
  return {
    accounts: accounts.docs.map(snapshot => {
      const { uid, email, displayName, firstName, lastName, role } = snapshot.data();
      return { uid, email, displayName: displayName || "", firstName: firstName || "", lastName: lastName || "", role };
    })
  };
});

exports.listCustomerProfiles = onCall(async request => {
  await requireRole(request, "admin");

  const customers = await db.collection("users")
    .where("role", "==", "shopper")
    .limit(100)
    .get();
  return {
    customers: customers.docs.map(snapshot => {
      const { uid, email, displayName, firstName, lastName, role } = snapshot.data();
      return { uid, email, displayName: displayName || "", firstName: firstName || "", lastName: lastName || "", role };
    })
  };
});

exports.listEmployeeDirectory = onCall(async request => {
  await requireRole(request, "hr");
  const employees = await db.collection("users")
    .where("role", "in", ["staff", "store", "driver", "security", "hr", "finance", "admin"])
    .get();
  return {
    employees: employees.docs
      .map(snapshot => {
        const { email, role } = snapshot.data();
        return { email, role };
      })
      .sort((a, b) => (a.email || "").localeCompare(b.email || ""))
  };
});

exports.setUserRole = onCall(async request => {
  await requireRole(request, "admin");

  const uid = typeof request.data?.uid === "string" ? request.data.uid.trim() : "";
  const role = request.data?.role;
  validateRole(role);
  if (!uid || uid === request.auth.uid) {
    throw new HttpsError("invalid-argument", "Choose another account to update.");
  }

  const userRef = db.collection("users").doc(uid);
  const adminControlRef = db.collection("settings").doc("adminControl");
  await db.runTransaction(async transaction => {
    const target = await transaction.get(userRef);
    if (!target.exists) {
      throw new HttpsError("not-found", "That account was not found.");
    }

    const previousRole = target.data().role;
    if (previousRole === "admin" || role === "admin") {
      const adminControl = await transaction.get(adminControlRef);
      const adminCount = adminControl.data()?.adminCount;
      if (!adminControl.exists || !Number.isInteger(adminCount) || adminCount < 1) {
        throw new HttpsError("failed-precondition", "Admin permissions are not initialized correctly.");
      }
      if (previousRole === "admin" && role !== "admin") {
        if (adminCount <= 1) {
          throw new HttpsError("failed-precondition", "The store must keep at least one admin account.");
        }
        transaction.update(adminControlRef, { adminCount: adminCount - 1 });
      } else if (previousRole !== "admin" && role === "admin") {
        transaction.update(adminControlRef, { adminCount: adminCount + 1 });
      }
    }

    transaction.update(userRef, { role });
  });
  return { uid, role };
});

exports.ensureCustomerProfile = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to create a customer account.");
  }

  const user = await auth.getUser(request.auth.uid);
  const displayName = typeof user.displayName === "string" ? user.displayName.trim().slice(0, 100) : "";
  const requestedFirstName = request.data?.firstName;
  const requestedLastName = request.data?.lastName;
  if ((requestedFirstName !== undefined && typeof requestedFirstName !== "string") ||
      (requestedLastName !== undefined && typeof requestedLastName !== "string")) {
    throw new HttpsError("invalid-argument", "Enter a valid first and last name.");
  }
  const firstNameInput = typeof requestedFirstName === "string" ? requestedFirstName.trim() : "";
  const lastNameInput = typeof requestedLastName === "string" ? requestedLastName.trim() : "";
  if (firstNameInput.length > 50 || lastNameInput.length > 50 ||
      Boolean(firstNameInput) !== Boolean(lastNameInput)) {
    throw new HttpsError("invalid-argument", "Enter both a first and last name, up to 50 characters each.");
  }
  const displayNameParts = displayName.split(/\s+/).filter(Boolean);
  const firstName = firstNameInput || displayNameParts.shift() || "";
  const lastName = lastNameInput || displayNameParts.join(" ");
  const profileRef = db.collection("users").doc(user.uid);
  return db.runTransaction(async transaction => {
    const profile = await transaction.get(profileRef);
    if (profile.exists) {
      const existing = profile.data();
      if (existing.role === "shopper") {
        const updates = {};
        if (displayName && existing.displayName !== displayName) updates.displayName = displayName;
        if (user.email && existing.email !== user.email) updates.email = user.email;
        if (firstName && existing.firstName !== firstName) updates.firstName = firstName;
        if (lastName && existing.lastName !== lastName) updates.lastName = lastName;
        if (Object.keys(updates).length) {
          transaction.update(profileRef, { ...updates, updatedAt: FieldValue.serverTimestamp() });
        }
      }
      return { role: profile.data().role };
    }
    transaction.create(profileRef, {
      uid: user.uid,
      email: user.email || "",
      displayName,
      firstName,
      lastName,
      role: "shopper",
      createdAt: FieldValue.serverTimestamp()
    });
    return { role: "shopper" };
  });
});

const supportCategories = new Set(["Account", "Orders", "Payments", "Delivery", "Technical", "IT", "HR", "Finance", "Security", "Store", "Driver", "Other"]);

exports.sendSupportMessage = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to send a support message.");
  }
  const text = typeof request.data?.text === "string" ? request.data.text.trim() : "";
  const category = typeof request.data?.category === "string" && supportCategories.has(request.data.category)
    ? request.data.category
    : "Other";
  if (!text || text.length > 1000) {
    throw new HttpsError("invalid-argument", "Enter a message between 1 and 1000 characters.");
  }

  const profile = await db.collection("users").doc(request.auth.uid).get();
  const role = profile.exists ? profile.data().role : null;
  const threadId = typeof request.data?.threadId === "string" ? request.data.threadId.trim() : request.auth.uid;
  if (role !== "admin" && threadId !== request.auth.uid) {
    throw new HttpsError("permission-denied", "You can only message in your own support chat.");
  }
  if (role === "admin" && threadId === request.auth.uid) {
    throw new HttpsError("invalid-argument", "Choose a customer chat thread to reply to.");
  }

  const threadRef = db.collection("supportChats").doc(threadId);
  const thread = await threadRef.get();
  let customerEmail = thread.data()?.customerEmail || "";
  if (!thread.exists) {
    const customer = await auth.getUser(threadId);
    customerEmail = customer.email || "";
  }
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(threadRef);
    if (!snapshot.exists) {
      transaction.create(threadRef, {
        customerUid: threadId,
        customerEmail,
        status: "open",
        category,
        lastMessage: text,
        lastSenderRole: role,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.update(threadRef, {
        status: "open",
        lastMessage: text,
        lastSenderRole: role,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });
  await threadRef.collection("messages").add({
    senderUid: request.auth.uid,
    senderRole: role,
    text,
    createdAt: FieldValue.serverTimestamp()
  });
  return { threadId };
});

exports.closeSupportThread = onCall(async request => {
  await requireRole(request, "admin");
  const threadId = typeof request.data?.threadId === "string" ? request.data.threadId.trim() : "";
  if (!threadId) throw new HttpsError("invalid-argument", "Select a support ticket first.");
  const threadRef = db.collection("supportChats").doc(threadId);
  const thread = await threadRef.get();
  if (!thread.exists) throw new HttpsError("not-found", "The support ticket was not found.");
  await threadRef.update({ status: "closed", updatedAt: FieldValue.serverTimestamp() });
  return { threadId, status: "closed" };
});

exports.replySupportMessage = onCall(async request => {
  await requireRole(request, "admin");
  return db.collection("supportChats").doc(request.data?.threadId || "").get()
    .then(async snapshot => {
      if (!snapshot.exists) throw new HttpsError("not-found", "The support chat was not found.");
      const text = typeof request.data?.text === "string" ? request.data.text.trim() : "";
      if (!text || text.length > 1000) {
        throw new HttpsError("invalid-argument", "Enter a message between 1 and 1000 characters.");
      }
      const threadRef = snapshot.ref;
      await threadRef.update({
        status: "open",
        lastMessage: text,
        lastSenderRole: "admin",
        updatedAt: FieldValue.serverTimestamp()
      });
      await threadRef.collection("messages").add({
        senderUid: request.auth.uid,
        senderRole: "admin",
        text,
        createdAt: FieldValue.serverTimestamp()
      });
      return { threadId: snapshot.id };
    });
});

exports.listSupportChat = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to view support messages.");
  }
  const profile = await db.collection("users").doc(request.auth.uid).get();
  const role = profile.exists ? profile.data().role : null;
  let threadId = request.auth.uid;
  if (role === "admin" && typeof request.data?.threadId === "string" && request.data.threadId.trim()) {
    threadId = request.data.threadId.trim();
  } else if (role !== "admin" && role !== "shopper") {
    throw new HttpsError("permission-denied", "Support chat is available to customers and admins.");
  }

  const messages = await db.collection("supportChats").doc(threadId)
    .collection("messages").orderBy("createdAt", "asc").limit(100).get();
  return { threadId, messages: messages.docs.map(snapshot => {
    const message = snapshot.data();
    return {
      id: snapshot.id,
      senderUid: message.senderUid,
      senderRole: message.senderRole,
      text: message.text,
      createdAt: message.createdAt?.toDate().toISOString() || null
    };
  }) };
});

exports.listSupportThreads = onCall(async request => {
  await requireRole(request, "admin");
  const threads = await db.collection("supportChats").orderBy("updatedAt", "desc").limit(100).get();
  return { threads: threads.docs.map(snapshot => {
    const thread = snapshot.data();
    return {
      id: snapshot.id,
      customerUid: thread.customerUid,
      customerEmail: thread.customerEmail || "",
      status: thread.status || "open",
      category: thread.category || "Other",
      lastMessage: thread.lastMessage || "",
      lastSenderRole: thread.lastSenderRole || "",
      updatedAt: thread.updatedAt?.toDate().toISOString() || null
    };
  }) };
});

function requiredText(value, label, maximum) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum) {
    throw new HttpsError("invalid-argument", `Enter a valid ${label}.`);
  }
  return value.trim();
}

function orderDate(snapshot) {
  const order = snapshot.data();
  return {
    id: snapshot.id,
    contact: order.contact,
    items: order.items,
    subtotal: order.subtotal,
    deliveryFeeKwd: order.deliveryFeeKwd || 0,
    deliveryFeePaymentStatus: order.deliveryFeePaymentStatus || "not_applicable",
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    createdAt: order.createdAt?.toDate().toISOString() || null
  };
}

async function createOrderRecord(request, paymentMethod) {
  const inputItems = request.data?.items;
  const contactInput = request.data?.contact;
  if (!Array.isArray(inputItems) || inputItems.length < 1 || inputItems.length > 50) {
    throw new HttpsError("invalid-argument", "Add between 1 and 50 different products to the order.");
  }

  const items = [];
  const seenVariants = new Set();
  for (const item of inputItems) {
    const productId = typeof item?.productId === "string" ? item.productId.trim() : "";
    if (!/^[a-z0-9-]{1,150}$/.test(productId)) {
      throw new HttpsError("invalid-argument", "The order contains an invalid product.");
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 25) {
      throw new HttpsError("invalid-argument", "Each product quantity must be between 1 and 25.");
    }
    const size = item.size === undefined ? "" : item.size;
    const color = item.color === undefined ? "" : item.color;
    if (typeof size !== "string" || size.length > 10 || (size && !allowedProductSizes.has(size)) ||
        typeof color !== "string" || color.trim() !== color || color.length > 30) {
      throw new HttpsError("invalid-argument", "Choose valid product size and color options.");
    }
    const variantKey = JSON.stringify([productId, size, color]);
    if (seenVariants.has(variantKey)) {
      throw new HttpsError("invalid-argument", "Combine quantities for repeated product options.");
    }
    seenVariants.add(variantKey);
    items.push({ productId, size, color, quantity: item.quantity });
  }

  const email = requiredText(contactInput?.email, "email address", 254).toLowerCase();
  const contact = {
    name: requiredText(contactInput?.name, "name", 100),
    email,
    phone: requiredText(contactInput?.phone, "phone number", 30),
    address: {
      street: requiredText(contactInput?.address?.street, "street address", 200),
      city: requiredText(contactInput?.address?.city, "city", 100),
      region: requiredText(contactInput?.address?.region, "state or region", 100),
      postalCode: requiredText(contactInput?.address?.postalCode, "postal code", 20),
      country: requiredText(contactInput?.address?.country, "country", 100),
      note: typeof contactInput?.address?.note === "string"
        ? contactInput.address.note.trim().slice(0, 500)
        : "",
      location: null
    }
  };
  const location = contactInput?.address?.location;
  if (location !== undefined && location !== null) {
    if (typeof location.latitude !== "number" || !Number.isFinite(location.latitude) ||
        location.latitude < -90 || location.latitude > 90 ||
        typeof location.longitude !== "number" || !Number.isFinite(location.longitude) ||
        location.longitude < -180 || location.longitude > 180) {
      throw new HttpsError("invalid-argument", "The shared delivery location is invalid.");
    }
    contact.address.location = { latitude: location.latitude, longitude: location.longitude };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("invalid-argument", "Enter a valid email address.");
  }

  if (request.auth) {
    const signedInUser = await auth.getUser(request.auth.uid);
    if (!signedInUser.email || signedInUser.email.toLowerCase() !== email) {
      throw new HttpsError("invalid-argument", "Use the signed-in account email for this order.");
    }
  }

  const orderRef = db.collection("orders").doc();
  const productRefs = items.map(item => db.collection("products").doc(item.productId));
  const productSnapshots = await db.runTransaction(async transaction => {
    const snapshots = await Promise.all(productRefs.map(ref => transaction.get(ref)));
    if (request.auth) {
      const profileRef = db.collection("users").doc(request.auth.uid);
      let profileSnapshot = await transaction.get(profileRef);
      if (!profileSnapshot.exists) {
        const signedInUser = await auth.getUser(request.auth.uid);
        const displayName = typeof signedInUser.displayName === "string" ? signedInUser.displayName.trim().slice(0, 100) : "";
        const [firstName = "", ...lastNameParts] = displayName.split(/\s+/).filter(Boolean);
        transaction.create(profileRef, {
          uid: signedInUser.uid,
          email: signedInUser.email || "",
          displayName,
          firstName,
          lastName: lastNameParts.join(" "),
          role: "shopper",
          createdAt: FieldValue.serverTimestamp()
        });
        profileSnapshot = null;
      }
    }

    let subtotalCents = 0;
    const orderItems = snapshots.map((snapshot, index) => {
      if (!snapshot.exists) {
        throw new HttpsError("not-found", "One of the products in your cart is no longer available.");
      }
      const product = snapshot.data();
      if (product.inStock === false) {
        throw new HttpsError("failed-precondition", `One of the products in your cart is out of stock: ${product.name || "Unknown product"}.`);
      }
      if (typeof product.name !== "string" || typeof product.category !== "string" ||
          typeof product.price !== "number" || !Number.isFinite(product.price) || product.price <= 0 ||
          product.price > 1000000) {
        throw new HttpsError("failed-precondition", "A product in your cart has invalid pricing. Contact the store.");
      }
      const sizeOptions = product.sizeOptions === undefined ? [] : product.sizeOptions;
      const colorOptions = product.colorOptions === undefined ? [] : product.colorOptions;
      if (!Array.isArray(sizeOptions) || sizeOptions.length > allowedProductSizes.size ||
          !sizeOptions.every(size => typeof size === "string" && allowedProductSizes.has(size)) ||
          !Array.isArray(colorOptions) || colorOptions.length > 20 ||
          !colorOptions.every(color => typeof color === "string" && color.length > 0 && color.length <= 30)) {
        throw new HttpsError("failed-precondition", "A product has invalid size or color options. Contact the store.");
      }
      const selected = items[index];
      const invalidSize = sizeOptions.length ? !sizeOptions.includes(selected.size) : Boolean(selected.size);
      const invalidColor = colorOptions.length ? !colorOptions.includes(selected.color) : Boolean(selected.color);
      if (invalidSize || invalidColor) {
        throw new HttpsError("invalid-argument", `Choose an available size and color for ${product.name}.`);
      }
      const unitPriceCents = Math.round(product.price * 100);
      const quantity = selected.quantity;
      subtotalCents += unitPriceCents * quantity;
      return {
        productId: snapshot.id,
        name: product.name,
        category: product.category,
        unitPriceCents,
        ...(selected.size ? { size: selected.size } : {}),
        ...(selected.color ? { color: selected.color } : {}),
        quantity
      };
    });

    if (subtotalCents > 100000000) {
      throw new HttpsError("invalid-argument", "The order subtotal exceeds the store limit.");
    }

    transaction.create(orderRef, {
      userId: request.auth?.uid || null,
      contact,
      items: orderItems,
      subtotalCents,
      subtotal: subtotalCents / 100,
      deliveryFeeKwd,
      deliveryFeePaymentStatus: "due_on_delivery",
      status: paymentMethod === "paypal" ? "awaiting_payment" : "requested",
      paymentStatus: paymentMethod === "paypal" ? "pending" : "due_on_delivery",
      paymentMethod,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return orderItems;
  });

  const subtotalCents = productSnapshots.reduce((total, item) => total + item.unitPriceCents * item.quantity, 0);
  return { orderRef, orderId: orderRef.id, subtotalCents, subtotal: subtotalCents / 100, deliveryFeeKwd };
}

function paypalApiBaseUrl() {
  const mode = paypalMode.value();
  if (mode === "sandbox") return "https://api-m.sandbox.paypal.com";
  if (mode === "live") return "https://api-m.paypal.com";
  throw new HttpsError("failed-precondition", "PayPal mode must be sandbox or live.");
}

async function paypalAccessToken(baseUrl) {
  const credentials = Buffer.from(`${paypalClientId.value()}:${paypalClientSecret.value()}`).toString("base64");
  const response = await fetch(`${baseUrl}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: "grant_type=client_credentials"
  });
  if (!response.ok) {
    console.error("PayPal authentication failed.", { status: response.status });
    throw new HttpsError("failed-precondition", "PayPal is not available. Please try another payment method.");
  }
  const result = await response.json();
  if (typeof result.access_token !== "string" || !result.access_token) {
    throw new HttpsError("internal", "PayPal did not provide an access token.");
  }
  return result.access_token;
}

async function paypalRequest(baseUrl, accessToken, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const body = await response.json();
  if (!response.ok) {
    console.error("PayPal API request failed.", { status: response.status, name: body.name });
    throw new HttpsError("unavailable", "PayPal could not process this request. Please try again.");
  }
  return body;
}

exports.createOrder = onCall({ enforceAppCheck: true }, async request => {
  const order = await createOrderRecord(request, "cash");
  return { orderId: order.orderId, subtotal: order.subtotal, deliveryFeeKwd: order.deliveryFeeKwd, paymentMethod: "cash" };
});

exports.recordCashPayment = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }
  const profile = await db.collection("users").doc(request.auth.uid).get();
  if (!profile.exists || !["admin", "finance"].includes(profile.data().role)) {
    throw new HttpsError("permission-denied", "Only finance staff or an admin can record cash payments.");
  }
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  const result = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "That order was not found.");
    const order = snapshot.data();
    if (order.paymentMethod !== "cash") {
      throw new HttpsError("failed-precondition", "Only cash-on-delivery orders can be recorded as cash received.");
    }
    if (order.paymentStatus === "paid") return { orderId, paymentStatus: "paid" };
    if (order.paymentStatus !== "due_on_delivery" || order.status === "cancelled") {
      throw new HttpsError("failed-precondition", "This order is not awaiting cash payment.");
    }
    transaction.update(orderRef, {
      paymentStatus: "paid",
      paidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { orderId, paymentStatus: "paid" };
  });
  return result;
});

exports.recordDeliveryFeePayment = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }
  const profile = await db.collection("users").doc(request.auth.uid).get();
  if (!profile.exists || !["admin", "finance"].includes(profile.data().role)) {
    throw new HttpsError("permission-denied", "Only finance staff or an admin can record delivery-fee payments.");
  }
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "That order was not found.");
    const order = snapshot.data();
    if (!Number.isFinite(order.deliveryFeeKwd) || order.deliveryFeeKwd <= 0) {
      throw new HttpsError("failed-precondition", "This order does not have a payable delivery fee.");
    }
    if (order.deliveryFeePaymentStatus === "paid") return { orderId, deliveryFeePaymentStatus: "paid" };
    if (order.deliveryFeePaymentStatus !== "due_on_delivery" || order.status === "cancelled") {
      throw new HttpsError("failed-precondition", "This delivery fee is not awaiting cash payment.");
    }
    transaction.update(orderRef, {
      deliveryFeePaymentStatus: "paid",
      deliveryFeePaidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { orderId, deliveryFeePaymentStatus: "paid" };
  });
});

function validateCheckoutSecret(request, order) {
  const secret = typeof request.data?.checkoutSecret === "string" ? request.data.checkoutSecret : "";
  if (!/^[A-Za-z0-9_-]{43,64}$/.test(secret) || typeof order.checkoutSecretHash !== "string") {
    throw new HttpsError("permission-denied", "This checkout cannot be authorized.");
  }
  const secretHash = createHash("sha256").update(secret).digest("hex");
  const supplied = Buffer.from(secretHash, "hex");
  const configured = Buffer.from(order.checkoutSecretHash, "hex");
  if (supplied.length !== configured.length || !timingSafeEqual(supplied, configured)) {
    throw new HttpsError("permission-denied", "This checkout cannot be authorized.");
  }
}

exports.createPayPalOrder = onCall({
  enforceAppCheck: true,
  secrets: [paypalClientId, paypalClientSecret]
}, async request => {
  const order = await createOrderRecord(request, "paypal");
  try {
    const baseUrl = paypalApiBaseUrl();
    const accessToken = await paypalAccessToken(baseUrl);
    const paypalOrder = await paypalRequest(baseUrl, accessToken, "/v2/checkout/orders", {
      method: "POST",
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          custom_id: order.orderId,
          description: "Store order products",
          amount: { currency_code: "USD", value: order.subtotal.toFixed(2) }
        }]
      })
    });
    if (typeof paypalOrder.id !== "string" || paypalOrder.status !== "CREATED") {
      throw new HttpsError("internal", "PayPal did not create a valid checkout.");
    }
    const checkoutSecret = randomBytes(32).toString("base64url");
    const checkoutSecretHash = createHash("sha256").update(checkoutSecret).digest("hex");
    await order.orderRef.update({
      paypalOrderId: paypalOrder.id,
      checkoutSecretHash,
      updatedAt: FieldValue.serverTimestamp()
    });
    return {
      orderId: order.orderId,
      paypalOrderId: paypalOrder.id,
      subtotal: order.subtotal,
      deliveryFeeKwd: order.deliveryFeeKwd,
      checkoutSecret
    };
  } catch (error) {
    await order.orderRef.update({
      status: "cancelled",
      paymentStatus: "failed",
      updatedAt: FieldValue.serverTimestamp()
    });
    throw error;
  }
});

exports.capturePayPalOrder = onCall({
  enforceAppCheck: true,
  secrets: [paypalClientId, paypalClientSecret]
}, async request => {
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const paypalOrderId = typeof request.data?.paypalOrderId === "string" ? request.data.paypalOrderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) || !/^[A-Za-z0-9-]{1,64}$/.test(paypalOrderId)) {
    throw new HttpsError("invalid-argument", "The PayPal checkout details are invalid.");
  }

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnapshot = await orderRef.get();
  if (!orderSnapshot.exists) throw new HttpsError("not-found", "That order was not found.");
  const order = orderSnapshot.data();
  validateCheckoutSecret(request, order);
  if ((request.auth && order.userId !== request.auth.uid) ||
      order.paymentMethod !== "paypal" || order.paypalOrderId !== paypalOrderId) {
    throw new HttpsError("permission-denied", "This PayPal checkout does not belong to this order.");
  }
  if (order.paymentStatus === "paid") {
    return { orderId, paymentStatus: "paid" };
  }
  if (order.paymentStatus !== "pending") {
    throw new HttpsError("failed-precondition", "This order is no longer awaiting payment.");
  }

  const baseUrl = paypalApiBaseUrl();
  const accessToken = await paypalAccessToken(baseUrl);
  const paypalOrder = await paypalRequest(
    baseUrl,
    accessToken,
    `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
    { method: "GET" }
  );
  if (!["APPROVED", "COMPLETED"].includes(paypalOrder.status) ||
      !Array.isArray(paypalOrder.purchase_units) ||
      paypalOrder.purchase_units.length !== 1 ||
      paypalOrder.purchase_units[0].custom_id !== orderId ||
      paypalOrder.purchase_units[0].amount?.currency_code !== "USD" ||
      paypalOrder.purchase_units[0].amount?.value !== order.subtotal.toFixed(2)) {
    throw new HttpsError("failed-precondition", "PayPal approval does not match this order total.");
  }

  const captureResponse = paypalOrder.status === "COMPLETED"
    ? paypalOrder
    : await paypalRequest(
      baseUrl,
      accessToken,
      `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`,
      { method: "POST", body: "{}" }
    );
  const capture = captureResponse.purchase_units?.[0]?.payments?.captures?.[0];
  if (captureResponse.id !== paypalOrderId || captureResponse.status !== "COMPLETED" ||
      typeof capture?.id !== "string" || !capture.id || capture.status !== "COMPLETED" ||
      capture.amount?.currency_code !== "USD" ||
      capture.amount?.value !== order.subtotal.toFixed(2)) {
    throw new HttpsError("failed-precondition", "PayPal has not confirmed the full order payment.");
  }

  await db.runTransaction(async transaction => {
    const latest = await transaction.get(orderRef);
    if (!latest.exists) throw new HttpsError("not-found", "That order was not found.");
    const latestOrder = latest.data();
    if (latestOrder.paymentStatus === "paid" && latestOrder.paypalCaptureId === capture.id) return;
    if (latestOrder.paymentStatus !== "pending" || latestOrder.paypalOrderId !== paypalOrderId) {
      throw new HttpsError("failed-precondition", "The order payment state changed. Contact the store.");
    }
    transaction.update(orderRef, {
      status: "confirmed",
      paymentStatus: "paid",
      paypalCaptureId: capture.id,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { orderId, paymentStatus: "paid" };
});

exports.cancelPayPalOrder = onCall({
  enforceAppCheck: true,
  secrets: [paypalClientId, paypalClientSecret]
}, async request => {
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const paypalOrderId = typeof request.data?.paypalOrderId === "string" ? request.data.paypalOrderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) || !/^[A-Za-z0-9-]{1,64}$/.test(paypalOrderId)) {
    throw new HttpsError("invalid-argument", "The PayPal checkout details are invalid.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const orderSnapshot = await orderRef.get();
  if (!orderSnapshot.exists) throw new HttpsError("not-found", "That order was not found.");
  const order = orderSnapshot.data();
  validateCheckoutSecret(request, order);
  if ((request.auth && order.userId !== request.auth.uid) ||
      order.paymentMethod !== "paypal" || order.paypalOrderId !== paypalOrderId) {
    throw new HttpsError("permission-denied", "This PayPal checkout does not belong to this order.");
  }
  if (order.paymentStatus === "paid") {
    return { orderId, paymentStatus: "paid" };
  }
  if (order.paymentStatus !== "pending") {
    return { orderId, paymentStatus: order.paymentStatus };
  }
  if (order.paymentStatus === "pending") {
    const baseUrl = paypalApiBaseUrl();
    const accessToken = await paypalAccessToken(baseUrl);
    const paypalOrder = await paypalRequest(
      baseUrl,
      accessToken,
      `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
      { method: "GET" }
    );
    if (!["CREATED", "VOIDED"].includes(paypalOrder.status)) {
      throw new HttpsError("failed-precondition", "PayPal has not confirmed that this checkout was cancelled.");
    }
    let finalPaymentStatus = "cancelled";
    await db.runTransaction(async transaction => {
      const latest = await transaction.get(orderRef);
      if (!latest.exists) throw new HttpsError("not-found", "That order was not found.");
      const latestOrder = latest.data();
      finalPaymentStatus = latestOrder.paymentStatus;
      if (latestOrder.paymentStatus === "pending") {
        transaction.update(orderRef, {
          status: "cancelled",
          paymentStatus: "cancelled",
          updatedAt: FieldValue.serverTimestamp()
        });
        finalPaymentStatus = "cancelled";
      }
    });
    return { orderId, paymentStatus: finalPaymentStatus };
  }
  return { orderId, paymentStatus: "cancelled" };
});

exports.listMyOrders = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to view your orders.");
  }
  const orders = await db.collection("orders")
    .where("userId", "==", request.auth.uid)
    .orderBy("createdAt", "desc")
    .limit(50)
    .get();
  return { orders: orders.docs.map(orderDate).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")) };
});

exports.listOrders = onCall(async request => {
  await requireRole(request, "admin");
  const orders = await db.collection("orders").orderBy("createdAt", "desc").limit(100).get();
  const now = Date.now();
  return {
    orders: orders.docs.map(snapshot => {
      const order = snapshot.data();
      const location = order.driverLocation;
      const locationIsFresh = order.trackingActive === true && location?.updatedAt &&
        now - location.updatedAt.toDate().getTime() <= 30000;
      return {
        ...orderDate(snapshot),
        assignedDriverUid: order.assignedDriverUid || null,
        trackingActive: order.trackingActive === true,
        driverLocation: locationIsFresh ? {
          latitude: location.latitude,
          longitude: location.longitude,
          updatedAt: location.updatedAt.toDate().toISOString()
        } : null
      };
    })
  };
});

exports.sendOrderToStore = onCall(async request => {
  await requireRole(request, "admin");
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const order = await orderRef.get();
  if (!order.exists) throw new HttpsError("not-found", "That order was not found.");
  const data = order.data();
  const paymentReady = data.paymentMethod === "cash" && data.paymentStatus === "due_on_delivery" ||
    data.paymentMethod === "paypal" && data.paymentStatus === "paid";
  if (data.status !== "confirmed" || !paymentReady) {
    throw new HttpsError("failed-precondition", "Confirm the order and verify online payment before sending it to the store.");
  }
  await orderRef.update({
    status: "sent_to_store",
    sentToStoreAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return { orderId, status: "sent_to_store" };
});

exports.listStoreOrders = onCall(async request => {
  await requireRole(request, "store");
  const orders = await db.collection("orders")
    .where("status", "in", ["sent_to_store", "preparing", "ready_for_pickup"])
    .limit(100)
    .get();
  return {
    orders: orders.docs.filter(snapshot => !snapshot.data().assignedDriverUid).map(snapshot => {
      const order = snapshot.data();
      return {
        id: snapshot.id,
        items: (order.items || []).map(item => ({
          name: item.name,
          size: item.size || "",
          color: item.color || "",
          quantity: item.quantity
        })),
        status: order.status,
        createdAt: order.createdAt?.toDate().toISOString() || null
      };
    }).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
  };
});

exports.updateStoreOrderStatus = onCall(async request => {
  await requireRole(request, "store");
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const status = request.data?.status;
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) || !["preparing", "ready_for_pickup"].includes(status)) {
    throw new HttpsError("invalid-argument", "Choose a valid store order status.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const updated = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "That order was not found.");
    const order = snapshot.data();
    const currentStatus = order.status;
    const validTransition = currentStatus === status ||
      currentStatus === "sent_to_store" && status === "preparing" ||
      currentStatus === "preparing" && status === "ready_for_pickup";
    if (!validTransition) {
      throw new HttpsError("failed-precondition", "That order has already moved to another step.");
    }
    if (status === "ready_for_pickup" && order.assignedDriverUid) {
      throw new HttpsError("failed-precondition", "A driver has already been assigned to this order.");
    }
    if (currentStatus !== status) {
      transaction.update(orderRef, {
        status,
        updatedAt: FieldValue.serverTimestamp(),
        ...(status === "ready_for_pickup" ? { readyForPickupAt: FieldValue.serverTimestamp() } : {})
      });
    }
    return status;
  });
  return { orderId, status: updated };
});

exports.listFinanceOrders = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to view payment records.");
  }
  const profile = await db.collection("users").doc(request.auth.uid).get();
  if (!profile.exists || !["admin", "finance"].includes(profile.data().role)) {
    throw new HttpsError("permission-denied", "You do not have permission to view payment records.");
  }
  const orders = await db.collection("orders").orderBy("createdAt", "desc").limit(100).get();
  return {
    orders: orders.docs.map(snapshot => {
      const order = snapshot.data();
      return {
        id: snapshot.id,
        items: (order.items || []).map(item => ({
          name: item.name,
          size: item.size || "",
          color: item.color || "",
          quantity: item.quantity
        })),
        subtotal: order.subtotal,
        deliveryFeeKwd: order.deliveryFeeKwd || 0,
        deliveryFeePaymentStatus: order.deliveryFeePaymentStatus || "not_applicable",
        status: order.status,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        createdAt: order.createdAt?.toDate().toISOString() || null
      };
    })
  };
});

exports.assignOrderDriver = onCall(async request => {
  await requireRole(request, "admin");
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const driverUid = typeof request.data?.driverUid === "string" ? request.data.driverUid.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) || !driverUid) {
    throw new HttpsError("invalid-argument", "Choose a valid order and driver.");
  }
  const driver = await db.collection("users").doc(driverUid).get();
  if (!driver.exists || driver.data().role !== "driver") {
    throw new HttpsError("failed-precondition", "The selected account is not a driver.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const order = await orderRef.get();
  if (!order.exists || order.data().status !== "ready_for_pickup") {
    throw new HttpsError("failed-precondition", "The store must mark this order ready before a driver can be assigned.");
  }
  if (order.data().trackingActive === true) {
    throw new HttpsError("failed-precondition", "The current driver must pause sharing before the order can be reassigned.");
  }
  const trackingToken = randomBytes(32).toString("base64url");
  const trackingTokenHash = createHash("sha256").update(trackingToken).digest("hex");
  await orderRef.update({
    assignedDriverUid: driverUid,
    trackingTokenHash,
    trackingExpiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
    trackingActive: false,
    driverLocation: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return { orderId, trackingToken };
});

exports.listDriverOrders = onCall(async request => {
  await requireRole(request, "driver");
  const orders = await db.collection("orders")
    .where("assignedDriverUid", "==", request.auth.uid)
    .limit(50)
    .get();
  return {
    orders: orders.docs.map(snapshot => {
      const order = orderDate(snapshot);
      return {
        ...order,
        trackingActive: snapshot.data().trackingActive === true,
        destination: order.contact.address.location || null,
        address: order.contact.address
      };
    }).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
  };
});

exports.listSecurityTracking = onCall(async request => {
  await requireRole(request, "security");
  const orders = await db.collection("orders")
    .where("trackingActive", "==", true)
    .limit(50)
    .get();
  const now = Date.now();
  return {
    deliveries: orders.docs.map(snapshot => {
      const order = snapshot.data();
      const location = order.driverLocation;
      const fresh = location?.updatedAt && order.trackingExpiresAt &&
        order.trackingExpiresAt.toDate().getTime() >= now &&
        now - location.updatedAt.toDate().getTime() <= 30000;
      return fresh ? {
        orderId: snapshot.id,
        status: order.status,
        location: {
          latitude: location.latitude,
          longitude: location.longitude,
          updatedAt: location.updatedAt.toDate().toISOString()
        }
      } : null;
    }).filter(Boolean)
  };
});

exports.updateDriverTracking = onCall(async request => {
  await requireRole(request, "driver");
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const action = request.data?.action;
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) || !["start", "location", "stop", "complete"].includes(action)) {
    throw new HttpsError("invalid-argument", "Choose a valid delivery tracking action.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const order = await orderRef.get();
  if (!order.exists || order.data().assignedDriverUid !== request.auth.uid) {
    throw new HttpsError("permission-denied", "This delivery is not assigned to your account.");
  }
  const data = order.data();
  if (!data.trackingTokenHash || !data.trackingExpiresAt ||
      data.trackingExpiresAt.toDate().getTime() < Date.now() ||
      ["fulfilled", "cancelled"].includes(data.status)) {
    throw new HttpsError("failed-precondition", "This delivery's tracking link has expired or ended.");
  }
  if (action === "start") {
    if (!["ready_for_pickup", "out_for_delivery"].includes(data.status)) {
      throw new HttpsError("failed-precondition", "The store must mark this order ready before delivery can start.");
    }
    await orderRef.update({
      trackingActive: true,
      driverLocation: FieldValue.delete(),
      status: "out_for_delivery",
      updatedAt: FieldValue.serverTimestamp()
    });
  } else if (action === "stop") {
    await orderRef.update({
      trackingActive: false,
      driverLocation: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    });
  } else if (action === "complete") {
    await orderRef.update({
      trackingActive: false,
      status: "fulfilled",
      driverLocation: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp()
    });
  } else {
    const latitude = request.data?.latitude;
    const longitude = request.data?.longitude;
    if (data.trackingActive !== true || typeof latitude !== "number" || !Number.isFinite(latitude) ||
        latitude < -90 || latitude > 90 || typeof longitude !== "number" ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw new HttpsError("invalid-argument", "A valid location is required while tracking is active.");
    }
    if (data.driverLocation?.updatedAt &&
        Date.now() - data.driverLocation.updatedAt.toDate().getTime() < 4000) {
      throw new HttpsError("resource-exhausted", "Location updates are limited to one every four seconds.");
    }
    await orderRef.update({
      driverLocation: { latitude, longitude, updatedAt: FieldValue.serverTimestamp() },
      updatedAt: FieldValue.serverTimestamp()
    });
  }
  return { orderId, action };
});

exports.getPublicTracking = onCall({ enforceAppCheck: true }, async request => {
  const token = typeof request.data?.token === "string" ? request.data.token : "";
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
    throw new HttpsError("invalid-argument", "This tracking link is invalid.");
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const matches = await db.collection("orders").where("trackingTokenHash", "==", tokenHash).limit(1).get();
  if (matches.empty) throw new HttpsError("not-found", "This tracking link is invalid or has expired.");
  const order = matches.docs[0].data();
  if (!order.trackingExpiresAt || order.trackingExpiresAt.toDate().getTime() < Date.now()) {
    throw new HttpsError("deadline-exceeded", "This tracking link has expired.");
  }
  const location = order.driverLocation;
  const locationIsFresh = location?.updatedAt &&
    Date.now() - location.updatedAt.toDate().getTime() <= 30000;
  return {
    status: order.status,
    trackingActive: order.trackingActive === true,
    location: order.trackingActive === true && locationIsFresh
      ? {
          latitude: location.latitude,
          longitude: location.longitude,
          updatedAt: location.updatedAt.toDate().toISOString()
        }
      : null,
    destination: ["fulfilled", "cancelled"].includes(order.status)
      ? null
      : order.contact?.address?.location || null
  };
});

exports.cancelCustomerOrder = onCall(async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to cancel your order.");
  }
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  if (!/^[A-Za-z0-9]{20}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "Choose a valid order.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const snapshot = await orderRef.get();
  if (!snapshot.exists) {
    throw new HttpsError("not-found", "That order was not found.");
  }
  const order = snapshot.data();
  if (order.userId !== request.auth.uid) {
    throw new HttpsError("permission-denied", "You can only cancel your own order.");
  }
  if (!["requested", "awaiting_payment", "confirmed"].includes(order.status)) {
    throw new HttpsError("failed-precondition", "This order is already being prepared and can no longer be cancelled here.");
  }
  await orderRef.update({
    status: "cancelled",
    trackingActive: false,
    driverLocation: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return { orderId, status: "cancelled" };
});

exports.updateOrderStatus = onCall(async request => {
  await requireRole(request, "admin");
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId.trim() : "";
  const status = request.data?.status;
  if (!/^[A-Za-z0-9]{20}$/.test(orderId) ||
      !["requested", "awaiting_payment", "confirmed", "cancelled"].includes(status)) {
    throw new HttpsError("invalid-argument", "Choose a valid order and status.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const order = await orderRef.get();
  if (!order.exists) {
    throw new HttpsError("not-found", "That order was not found.");
  }
  const currentStatus = order.data().status;
  const validTransition = status === "cancelled" && !["fulfilled", "cancelled"].includes(currentStatus) ||
    status === currentStatus ||
    currentStatus === "requested" && status === "confirmed" ||
    currentStatus === "awaiting_payment" && status === "confirmed";
  if (!validTransition) {
    throw new HttpsError("failed-precondition", "Orders must follow the store preparation and delivery workflow.");
  }
  const updates = { status, updatedAt: FieldValue.serverTimestamp() };
  if (status === "cancelled") {
    updates.trackingActive = false;
    updates.driverLocation = FieldValue.delete();
  }
  await orderRef.update(updates);
  return { orderId, status };
});
