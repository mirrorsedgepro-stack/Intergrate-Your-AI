# Nexus on Google Play

Everything here is a draft for the person who owns the Play developer account. Google asks that person to make
the declarations (Data safety, content rating, target audience), so read them before submitting them.

**Status:** the Android app has not been run on a device yet. Install the APK on a phone and use it before any of
this.

## What has to be done by hand, once

1. **Developer account.** Sign up at play.google.com/console (one-off fee, identity check). A personal account
   opened after 13 November 2023 has to run a closed test with at least 12 testers opted in for 14 days in a row
   before Google lets the app go to production; an organisation account does not.
2. **Signing key.** Make the keystore (README: Code signing) and add `ANDROID_KEYSTORE_BASE64`,
   `ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS` as repository secrets. Keep a copy somewhere safe.
   With Play App Signing (the default) Google signs what phones install with its own key, and this keystore is only
   the *upload key*. A copy installed from Play and a copy installed from the GitHub APK are then signed
   differently: one can't update the other; uninstall first when switching.
3. **Create the app** in Play Console: name "Nexus Terminal" (see `listing/en-US/title.txt`), app (not game), free.
   The package name is `com.nexus.terminal`. It is taken from the first bundle and can never be changed, so
   change `package=` in `packaging/android/AndroidManifest.xml` *before* the first upload if you want another.
4. **Fill in the app content pages** from the drafts here: privacy policy address (`privacy-policy.md`, once it is
   on main its GitHub page is a public address), Data safety (`data-safety.md`), ads: none, app access: all of
   it works without an account, content rating questionnaire (a utility: no violence, no user-generated content
   shared publicly; team chat is stored on the user's own machine), target audience: 18 and over, not a news app,
   no health, finance or government claims.
5. **Store listing:** the texts in `listing/en-US/`, the 512x512 icon (`assets/icon-1024.png` scaled down), a
   1024x500 feature graphic and at least two phone screenshots. The graphic and the screenshots still have to be
   made: take the screenshots from the phone once the app runs there.
6. **First upload, by hand.** Build with the keystore set (or take `android-bundle` from a Release run) and upload
   `Nexus-<version>-android.aab` to *Testing → Internal testing*. Google's API refuses uploads for an app that has
   never had one.
7. **Automatic uploads after that.** In Google Cloud make a service account and a JSON key for it, enable the
   *Google Play Android Developer API*, invite the account's email under *Users and permissions* in Play Console
   with permission to release to testing tracks for this app, and put the JSON text in the repository secret
   `PLAY_SERVICE_ACCOUNT_JSON`. Each published release then goes to the `internal` track (repository variable
   `PLAY_TRACK` to change it). Promotion to production stays a button in Play Console.

## Things a reviewer may ask about

- **It is an SSH client and terminal.** It runs commands on machines the user adds, and Android's own shell inside
  the app's sandbox ("This device"). It does not download or run code on the phone.
- **Agent installers** (Claude, Antigravity, OpenClaw, Tailscale) are commands the user chooses to run on their own
  computers over SSH, not on the phone.
- **Updates.** A copy installed by Play does not check GitHub for updates (`from_play_store` in `src/android.rs`).
- **Permissions:** only `INTERNET`.
