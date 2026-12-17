const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");

const projectId = process.env.FIREBASE_PROJECT_ID;
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();

if (!projectId || !email) {
  console.error("Set FIREBASE_PROJECT_ID and ADMIN_EMAIL before running this script.");
  process.exitCode = 1;
} else {
  initializeApp({ projectId });

  async function bootstrapAdmin() {
    const auth = getAuth();
    const db = getFirestore();
    const user = await auth.getUserByEmail(email);
    const userRef = db.collection("users").doc(user.uid);
    const adminControlRef = db.collection("settings").doc("adminControl");
    await db.runTransaction(async transaction => {
      const adminControl = await transaction.get(adminControlRef);
      if (adminControl.exists) {
        throw new Error("An admin has already been initialized. Use the store's admin panel to manage accounts.");
      }
      transaction.create(userRef, {
        uid: user.uid,
        email: user.email,
        role: "admin",
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.create(adminControlRef, { adminCount: 1 });
    });
    console.log(`Granted the initial admin role to ${user.email}.`);
  }

  bootstrapAdmin().catch(error => {
    console.error("Could not bootstrap the initial admin.", error);
    process.exitCode = 1;
  });
}
