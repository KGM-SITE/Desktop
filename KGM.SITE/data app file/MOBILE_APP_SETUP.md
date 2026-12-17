# daymay Android and iPhone app preparation

The `mobile` folder contains a Capacitor project shell for packaging the daymay store as Android and iOS apps. The app name is set to **daymay**. The blue-and-green icon source is `assets/daymay-icon.svg`; it is copied into the mobile web bundle along with the web manifest. Android and iOS store builds still need their platform-sized native icon artwork generated and applied. This is not yet a signed app or a store listing. The same Firebase project and public store configuration are used by the website and mobile app.

## Before building

1. Finish Firebase setup and deploy the website and Cloud Functions by following [ADMIN_SETUP.md](./ADMIN_SETUP.md).
2. Set `publicSiteUrl` in `firebase-config.js` to the real HTTPS Hosting URL for the store. Admin-created customer tracking links must open the hosted website, not the app's private WebView address.
3. Configure and test Firebase Authentication, App Check, Google Maps, and payment flows on actual devices. Check that the Firebase Authentication authorized domains and App Check configuration work in the Capacitor WebView. Keep all service-account and PayPal secret credentials on the server.
4. Choose a permanent unique reverse-domain application ID to replace `com.kgm.goods` in `mobile/capacitor.config.json` before generating the platform projects. Changing it later means creating new store application listings; the display name can be changed independently.
5. Prepare original app-store artwork, screenshots, support contact details, privacy disclosures, and a public privacy policy. The store collects account, delivery, payment-status, and optional precise location data. Explain the location purpose and obtain consent before sharing it.

## Android build (Windows or macOS)

Install Node.js 22 or later, Android Studio, and an Android SDK. In PowerShell, from the project folder:

```powershell
Set-Location .\mobile
npm install
npm run add:android
npm run open:android
```

In Android Studio, configure the release signing key, test on physical Android devices, and create a signed Android App Bundle (AAB). Keep the signing key and passwords private and backed up. Create the Play Console listing and upload the AAB through Google's required testing/review process.

## iPhone build (requires macOS)

Apple builds require a Mac with a compatible Xcode installation and an Apple Developer account. In Terminal on the Mac:

```sh
cd mobile
npm install
npm run add:ios
npm run open:ios
```

Set the same permanent bundle identifier in Xcode, configure signing with the Apple Developer team, test on physical iPhones, archive the release, then upload it through Xcode/Transporter to App Store Connect. Complete Apple's privacy, account, and review requirements.

## Important release limitations

- This repository can prepare the app shell, but it cannot submit or publish apps without the owner's developer accounts, signing credentials, store listing details, and review.
- This Windows machine does not have Node.js, Android Studio/SDK, or Xcode available, so native Android/iOS builds cannot be produced or tested here. An iOS release must be built on macOS.
- The app currently supports account creation but does not provide in-app account deletion. Add and test an account-deletion flow that handles associated customer data before submitting to stores whose account policies require it.
- Test browser geolocation, Firebase Authentication/App Check, maps, and payment behavior inside both native apps; WebView behavior can differ from a normal browser. Do not release until these live integrations work on physical devices.
- Store approval is determined by Google and Apple. A packaged web view is not approval-guaranteed; provide complete native-app functionality, accurate privacy disclosures, original artwork, and a useful customer experience.
