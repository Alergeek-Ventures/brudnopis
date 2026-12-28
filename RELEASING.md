# Releasing Brudnopis

The app ships on Google Play as `ventures.alergeek.brudnopis`, built and submitted with EAS
(project `@alergeek/notes`). An agent can run the whole update procedure below without the owner,
as long as only code changed. Ask the owner first when a release changes anything else: the store
listing, countries, price, permissions, collected data or the privacy policy.

## Facts

- **Version code** is kept by EAS (`appVersionSource: remote`). Every `production` build
  increments it; never set it in `app.json`.
- **Version name** is `expo.version` in `app.json`. Bump it for every production release.
- **Submit profile** `production` in `eas.json` goes to the Production track and releases to 100% of
  users once Google's review passes; managed publishing is off. The owner decided on Dec 28, 2026 to
  skip open testing: try the APK on a tablet, then release straight to Production.
- Google Play accepts each version code once, so a build submitted to one track cannot be submitted
  to another. Promote it in Play Console instead, or build again.
- There are no over-the-air updates (`expo-updates` is not installed): every change needs a build.
- **Keys.** EAS holds the upload keystore (certificate SHA-256
  `16e94cb9f8840f76f986778484e0d5f18bc92a574f1fc0ca1b2c04348c35d56e`) and the Google
  service account used by `eas submit`. Google holds the app signing key
  (`153381774285cbc7fff008cb4f030e6c24cec6d3be213db15ff10ba88c297048`) and
  signs what users download. An APK signed with one key does not install over the other.

## Update procedure

Run everything from a clean checkout of `main` that matches `origin/main`, inside `devenv shell`.
EAS CLI must be logged in (`pnpm dlx eas-cli@latest whoami`) as a member of the `alergeek` account.

1. Check the code:

   ```bash
   pnpm install --frozen-lockfile
   pnpm exec expo customize tsconfig.json && pnpm exec expo export -p android # generate types for tsc
   pnpm lint && pnpm exec tsc --noEmit && pnpm test --run
   ```

2. If the change touches the canvas, pen input or saving, try it on a tablet first (see
   [Tablets without the Play Store build](#tablets-without-the-play-store-build)). Tests do not cover
   native drawing. Say in the release report which firmware it was tried on: Wave or stock BOOX.
   A tablet with Wave does not run the Onyx pen code, so changes to it go out untried; that does not
   hold a release back.

3. Bump `expo.version` in `app.json`, commit as `chore(release): <version>` and push to `main`.

4. Build in the cloud and submit to Production when the build finishes:

   ```bash
   pnpm dlx eas-cli@latest build -p android --profile production --non-interactive --auto-submit
   ```

5. Confirm that the build and the submission both report `FINISHED`. The build list also shows the
   version code:

   ```bash
   pnpm dlx eas-cli@latest build:list -p android --limit 1
   pnpm dlx eas-cli@latest submit:list
   ```

   If only the submission failed, fix the cause and submit the same build again with
   `pnpm dlx eas-cli@latest submit -p android --profile production --id <build id> --non-interactive`.

6. Tag the released commit with the version name and code, for example `v1.1.0-10`, and push the
   tag.

7. Google's review follows. The release is live when Play Console shows it as available on the
   Production track, or when the version on the
   [store page](https://play.google.com/store/apps/details?id=ventures.alergeek.brudnopis) changes.

If a release is broken, halt it in Play Console (Production > Manage rollout) and ship a fix as a
new version. Google Play cannot return users to an older version code.

## Tablets without the Play Store build

A tablet with an APK signed by the upload key (for example one running the open Wave system) cannot
update from Google Play. Give it an APK of the same commit, signed by the same upload key:

```bash
pnpm dlx eas-cli@latest build -p android --profile apk --local --non-interactive --output brudnopis.apk
adb install -r brudnopis.apk
```

The `apk` profile does not increment the version code: it uses the last one issued by EAS. An APK
with the same version code installs over the previous one, so a change can be tried on a tablet
before the store build; install a fresh APK after it to match the store version. `adb install -r`
keeps the app's data.

## Native libraries and 16 KB pages

From February 1, 2027 Google Play rejects updates whose 64-bit native libraries do not support
16 KB memory pages. Each `LOAD` segment must be aligned to 16384 bytes. After changing a native
library or the NDK, check the app bundle's **Memory page size** in Play Console (App bundle
explorer), or run `llvm-readelf -lW` on every `lib/arm64-v8a/*.so` and `lib/x86_64/*.so`.
