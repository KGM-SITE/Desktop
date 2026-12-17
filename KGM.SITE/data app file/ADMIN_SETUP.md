# Firebase admin setup

The store's admin panel uses Firebase Authentication for sign-in, Cloud Functions for account administration, and Firestore for products and permissions. Do not add passwords or service-account credentials to the website.

## 1. Create and configure a Firebase project

1. Create a Firebase project and register a Web app in the Firebase console.
2. Enable **Authentication → Sign-in method → Email/Password** and **Google**. For Google, select a support email and save the provider settings. Firebase manages the web OAuth client for this sign-in flow; do not put a Google client secret in the website.
3. Create a **Cloud Firestore** database.
4. Create a **Firebase Storage** bucket and copy its bucket name into `storageBucket` in `firebase-config.js`.
5. Configure **App Check** for the Web app using the **reCAPTCHA Enterprise** provider. Register the development and production domains with reCAPTCHA Enterprise and App Check, then copy the public site key into `appCheckSiteKey` in `firebase-config.js`.
6. Copy the Web app configuration into `firebase-config.js`. These web-app settings, the PayPal client ID, and the App Check site key are public identifiers, not admin credentials. Never put a service-account key or PayPal secret in this file.
7. Add your local development hostname and your production hostname to **Authentication → Settings → Authorized domains**. For production, host the site over HTTPS.
8. Install Node.js 22 or later, the Google Cloud CLI, and the Firebase CLI. Sign in to Firebase and select the project:

   ```powershell
   npm install -g firebase-tools
   firebase login
   firebase use --add
   ```

   Choose the project created above when prompted.

## 2. Deploy the protected backend

Cloud Functions deployment requires a Firebase project on the Blaze billing plan. The functions include PayPal endpoints, so create a PayPal sandbox REST app and set its credentials before deploying. Generate a strong, one-time owner setup code and save it temporarily in a password manager:

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
firebase functions:secrets:set OWNER_SETUP_CODE
firebase functions:secrets:set PAYPAL_CLIENT_ID
firebase functions:secrets:set PAYPAL_CLIENT_SECRET
```

When prompted, enter the generated owner code and the PayPal sandbox app credentials. The owner code is never added to the website or source code. Keep the default `PAYPAL_MODE=sandbox` during setup and testing. Then deploy the security rules and backend:

```powershell
npm --prefix functions install
firebase deploy --only firestore,storage,functions
```

The Firestore rules make the catalog public to read, allow staff and admins to edit products, and prevent browser clients from writing account or order records. Storage rules let the public read product photos; staff can upload and remove their own photos, while admins can manage all product photos. Uploads are limited to JPG, PNG, or WebP images no larger than 5 MB. Callable functions check the caller's role against the server-owned Firestore user profile before creating accounts, listing accounts, or changing permissions. Order, owner-setup, and PayPal functions require a valid Firebase App Check token.

## 3. Create the first admin

After deploying the backend and the configured website, open the store and select **Account / sign in**. Use **Create the first owner admin**:

1. Enter the owner's email, a strong password of at least 12 characters, and the one-time setup code you saved.
2. Select **Create owner admin account**. The app creates or signs into that Firebase Authentication account and claims the initial admin role on the server.
3. The server accepts this only once, only while no admin exists, and only with the secret setup code. After the first admin is created, the in-app form cannot grant additional admin access; create additional accounts through **Accounts and permissions**.

Do not share the setup code or put it in the website files. If you have already bootstrapped the first admin with the alternative script below, the in-app first-owner setup is intentionally disabled.

Alternatively, an operator can still initialize the first admin with the one-time bootstrap script. Install the Google Cloud CLI and sign in for local Application Default Credentials:

```powershell
gcloud auth application-default login
$env:FIREBASE_PROJECT_ID = "your-firebase-project-id"
$env:ADMIN_EMAIL = "owner@example.com"
npm --prefix functions run bootstrap-admin
```

The script grants that existing account the initial admin role in Firestore. After setup, publish or update the website:

```powershell
firebase deploy --only hosting
```

Sign in at the store using **Account / sign in**.

## 4. Add accounts and manage permissions

After the store is deployed, company staff open the store website and select **Account / sign in**. An admin signs in with the account created above and uses **Accounts and permissions** to create each employee's account and assign a role. Employees use the one-time setup link to set their password, then sign in through the same **Account / sign in** button. Do not share the owner's admin login.

From the signed-in admin panel:

- **Shopper** can sign in but has no store-management access.
- **Staff** can add, edit, and delete products.
- **Store team** signs in to a store-only order queue. They see order items (not customer/payment details), start preparation, then mark orders ready for driver pickup.
- **Driver** signs in to a driver-only view: the storefront and shopping cart are hidden, and the account shows only deliveries assigned to that driver. Drivers can start, pause, or complete their location sharing.
- **Security** can view fresh locations for active deliveries only. Security cannot see customer names, phone numbers, addresses, or payment records.
- **HR** can view the employee email/department directory only. HR cannot create accounts or change permissions.
- **Finance** signs in to a finance-only view with the storefront and shopping cart hidden. Finance can view order items, totals, order status and payment status, and record cash received, but cannot see customer contact or delivery details.
- **Admin** can manage products, create accounts, and change account roles.

Admins can see customer names, email addresses, and roles in the **Customer Database** section of **Accounts and permissions**. Staff and admin sign-in accounts appear separately under **User Accounts**. These are separate admin views of the same Firestore `users/{uid}` collection, filtered by role; this avoids duplicating account identity data. Order records remain separate and available in the order management views. Do not store passwords in Firestore.

Only an admin can create an account. In **Accounts and permissions**, choose the employee's department permission (Security, HR, or Finance) or another appropriate role. The app creates the account through a protected Cloud Function and displays a one-time password-setup link for the admin to share with that person. Treat this link like a password; do not post it publicly. An admin can change another user's role in the account list. The last admin cannot be demoted.

Role checks for product writes use Firestore user profiles, and account-management functions check the same server-owned profiles. A browser-only role setting cannot grant access. Account records are private to admins, except that a signed-in user can read their own role so the interface can update when permissions change.

The initial-admin bootstrap also creates a private `settings/adminControl` record. Cloud Functions update its admin count transactionally when granting or removing admin roles, preventing concurrent role changes from removing the last admin. Client access to this record is denied by the Firestore rules.

If an employee or owner forgets their password, open **Account / sign in**, enter the account email, and select **Forgot password?**. Firebase sends a reset link if the account exists. Check spam/junk if the email does not arrive, and verify **Authentication → Settings → Authorized domains** and the Firebase Authentication email templates.

## Local preview and sample products

The local preview continues to show sample products until Firebase and App Check are configured. The cart can be used as a demo, but orders are not saved and no payment is taken until setup and deployment are complete. Once connected, an admin or staff member can load the sample catalog into an empty Firestore catalog. Product edits are then shared through Firestore.

## Customer accounts, orders, and payment

- Customers can sign up with their first name, last name, email, and a password of at least 8 characters. Their names are saved to their customer profile, and they are signed in automatically after signup so they can see their own order history. Returning customers can sign in with email and password or **Continue with Google**; Google sign-in creates a shopper profile for a new customer without changing an existing managed account's role. Guest checkout remains available; an optional checkbox creates an account during checkout.
- Customers open a product to select its configured options before adding it to the cart. Admins and Staff can set optional sizes (S, M, L, XL, XXL, 3XL, 4XL) and colors per product. The chosen size and color are checked against the current catalog on the server and saved with each order.
- Checkout collects a name, email, phone number, and delivery address. The backend re-reads product prices from Firestore and creates an order request with a server-calculated product subtotal and a fixed 300.000 KWD delivery fee. It never trusts prices or fees submitted by the browser.
- Customers may optionally use **Use my current location for delivery** to add a GPS pin to their order. The browser asks for location permission; the address can still be entered without sharing a pin.
- Customers can choose **cash on delivery** or online checkout. Product prices and PayPal payments are in USD. The separate 300.000 KWD delivery fee is payable in cash to the driver on delivery, even when products were paid online. Admins and Finance should use the separate product-cash and delivery-fee actions only after receiving the corresponding cash. Product payment status and delivery-fee payment status are tracked separately.
- Order fulfillment workflow: the admin confirms the order and selects **Send order to store**. The Store Team marks it **Being prepared**, then **Ready for driver**. The admin assigns a driver only after the ready step; the driver starts tracking and completes delivery. The admin order list refreshes progress and current fresh driver location automatically while open.
- PayPal checkout charges only the server-calculated product subtotal in USD. The 300.000 KWD delivery fee is not converted or charged by PayPal; it is collected separately in cash on delivery and has its own payment status. The PayPal secret is stored as a Firebase Functions secret and is never sent to the browser. The backend creates the PayPal order, checks the approved amount and currency, captures it server-side, and changes the product payment status to paid only after PayPal confirms a completed capture.
- The PayPal checkout requests card funding, so customers may be offered a debit/credit card or PayPal wallet. Card availability depends on the merchant account, customer location, and PayPal eligibility; test with the Kuwait-registered business account and confirm available funding methods before promising card acceptance. The store never handles or stores card numbers.
- Set up a PayPal Business account and create separate sandbox and live REST API apps in the PayPal Developer Dashboard. Confirm that PayPal supports receiving and settling payments for the company's Kuwait-registered account before switching to live; availability and settlement options depend on PayPal's current country and account policies.
- Put the sandbox app's client ID in `paypalClientId` in `firebase-config.js`, and set the matching server secrets without adding them to source control:

  ```powershell
  firebase functions:secrets:set PAYPAL_CLIENT_ID
  firebase functions:secrets:set PAYPAL_CLIENT_SECRET
  ```

  Enter the sandbox app credentials when prompted. Keep `PAYPAL_MODE` at its default, `sandbox`, while testing. To use live payments after confirming merchant eligibility, add `PAYPAL_MODE=live` to a local `functions/.env.<project-id>` file, update `paypalClientId` to the live app's client ID, set both Firebase secrets to the live app credentials, then redeploy functions. Never commit that local environment file or disclose the secret in chat. Deploy the site and functions:

  ```powershell
  firebase deploy --only hosting,functions
  ```

- Test the entire flow with PayPal sandbox buyer and seller accounts first. Verify successful online payment, buyer cancellation, cash-on-delivery orders, and recording cash received. Confirm the admin order list shows online payments as paid only for completed captures. Do not enable live checkout until the live credentials and PayPal merchant account have been validated.
- Only admins can see customer contact/address details or update order status. Admins and Finance can see limited order/payment records; Finance receives no customer contact or delivery details. Customers can read only their own order history through a protected server function. Browser clients cannot directly read or write order documents.
- Configure Firebase App Check before offering checkout publicly. No card numbers or CVVs are collected by this store.

## Google Maps and live delivery tracking

Live tracking needs the Firebase backend deployed, App Check configured, a Google Maps API key, and a secure HTTPS website (localhost is also accepted for development). In Google Cloud Console:

1. Enable billing for the Google Cloud project linked to the store.
2. Enable **Maps JavaScript API**. Create a browser API key and restrict it to the production website's HTTP referrers (and localhost during development). Restrict the key to the Maps JavaScript API.
3. Add that public browser key to `googleMapsApiKey` in `firebase-config.js`. This is not a server secret, but it must have HTTP-referrer and API restrictions. Never use a service-account key in this file.
4. Deploy the site and functions after configuring Firebase and App Check:

   ```powershell
   firebase deploy --only hosting,functions
   ```

An admin creates a driver account in **Accounts and permissions**, then uses **Customer order requests** to choose that driver and assign an open order. Assigning creates a new private tracking link, shown once in the admin panel; copy and send it directly to the customer. Creating a replacement link invalidates the previous link. Treat a tracking link as a private bearer credential: anyone who has it can see the live position and delivery status, so do not post or forward it publicly.

The driver signs in to the same site, opens **My assigned deliveries** on a phone, and selects **Start live tracking**. The browser requests GPS permission and sends updates approximately every five seconds while the page is open. The driver can pause sharing or complete the delivery; both actions stop sharing and remove the last stored coordinate. Tracking links expire automatically after 48 hours. If the driver closes the page or loses connectivity, customers stop receiving current coordinates after 30 seconds; the driver should reopen the site and resume or stop the delivery as appropriate. GPS availability requires phone location services and browser permission.

Coordinates and tracking-token hashes are not readable directly by browser Firestore clients. Callable backend functions authorize driver updates against the assigned driver account, validate coordinates, and return a customer's location only when the unguessable tracking token is valid. Only the latest coordinate is retained while a delivery is active; assigning a driver or ending a delivery clears the previous coordinate. Test with a driver account and a customer test order before sharing tracking links with customers.
