# Chrome Web Store submission guide

Use this reference when filling out the Chrome Web Store Developer Dashboard for `ReFlow - Learn English Vocabulary`.

## 1. Upload draft and configure Google Drive OAuth

Follow these steps in order if you want Google Drive backup (`chrome.identity.getAuthToken`) to work under your published Extension ID.

1. Register a developer account at the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole), pay the one-time $5 registration fee, and verify your contact email on the **Account** page.
2. Run `pnpm zip` locally to generate `release.zip`.
3. Click **New Item** in the Developer Dashboard and upload `release.zip`. Do not click **Submit for review** yet.
4. Copy the 32-character Extension ID that Chrome Web Store assigns to your draft item. You can find it in the dashboard URL and on the item overview header.
5. Open the [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
6. Open **APIs & Services > Library**, search for **Google Drive API**, and click **Enable**.
7. Open **APIs & Services > OAuth consent screen**. Choose **External**, fill in the app name (`ReFlow - Learn English Vocabulary`) and support email, and add the non-sensitive scope `https://www.googleapis.com/auth/drive.file`.
8. Open **APIs & Services > Credentials**, click **Create Credentials > OAuth client ID**, select **Chrome Extension** as the application type, and paste your 32-character Extension ID into **Item ID**.
9. Copy the generated Client ID (`<id>.apps.googleusercontent.com`) and replace `oauth2.client_id` in `manifest.json`.
10. Run `pnpm zip` again, upload the new `release.zip` on the **Package** tab to replace the draft package, then complete the Store Listing and Privacy Practices tabs below before submitting for review.

If you decide not to ship Google Drive sync, remove the `oauth2` block and the `identity` permission from `manifest.json` before uploading.

## 2. Store listing copy

- **Name:** `ReFlow - Learn English Vocabulary`
- **Summary (132 chars max):** `Learn English as you browse. See inline Chinese meanings, look up unfamiliar words, and save context from web pages and YouTube.`
- **Category:** Education (or Productivity)
- **Language:** English
- **Icon:** `public/icon.png` (128x128 PNG)
- **Screenshots:** `screenshots/store-highlight.png`, `screenshots/store-options.png`, and `screenshots/store-words.png` (1280x800, 24-bit RGB PNG, no alpha channel)
- **Privacy policy URL:** `https://github.com/AsIsacy/ReFlow/blob/main/PRIVACY.md`

### Full description (paste into Store listing in the Developer Dashboard)

Learn English through the things you already read and watch.

ReFlow turns everyday browsing into a personalized vocabulary learning experience. Get inline Chinese meanings for unfamiliar English words without interrupting your reading, and focus on the words you actually need to learn.

• Read in English without losing your flow. See concise Chinese word meanings as you read, look up unfamiliar words on web pages and YouTube subtitles, and choose an optional highlight style.

• Focus on your vocabulary level. Choose which vocabulary levels to study and mark words as known so they no longer distract you.

• Learn words in context. Save words with their original sentences, then revisit them in your vocabulary manager or Chrome side panel.

• Keep reading. Use Zen mode and keyboard shortcuts to quickly update your known words.

• Keep your vocabulary yours. ReFlow has no developer-operated backend or tracking analytics. Optional backups let you keep your vocabulary in Google Drive or GitHub Gist.

Whether you are reading articles, exploring documentation, or watching YouTube, build vocabulary from real English instead of isolated word lists.

Source code: https://github.com/AsIsacy/ReFlow

## 3. Privacy practices and permission justifications

### Single purpose description

`ReFlow - Learn English Vocabulary highlights unfamiliar English words on web pages and YouTube subtitles, shows dictionary definitions on hover or double-click, and lets users track known words and review saved contexts.`

### Permission justifications

| Permission | Justification |
| --- | --- |
| `storage` | Stores the user's known word list, saved word contexts, offline dictionary index, and extension preferences locally and via Chrome sync. |
| `activeTab` | Reads the active tab's URL and title to save word contexts and toggle highlighting on the current site. |
| `tabs` | Opens the options, review, PDF, and EPUB reader pages and notifies open tabs when the user changes vocabulary or display settings. |
| `scripting` | Injects helper scripts on demand to refresh highlights or run user-triggered page actions. |
| `tts` | Pronounces English words using Chrome's text-to-speech API when online audio is unavailable or turned off. |
| `offscreen` | Plays dictionary pronunciation audio clips inside a Manifest V3 offscreen document (`audio.html`). |
| `identity` | Authenticates with the user's Google account (`drive.file` scope) only when the user enables optional Google Drive vocabulary backup. |
| `contextMenus` | Adds a context menu action so users can look up or mark selected words on any web page. |
| `sidePanel` | Displays the vocabulary manager and settings inside Chrome's Side Panel. |
| `alarms` | Schedules periodic background backups when the user turns on automatic Google Drive or GitHub Gist sync. |
| `declarativeNetRequest` | Applies static header rules from `rules.json` so dictionary requests to supported providers succeed cleanly. |
| `host_permissions` (`collinsdictionary.com`, `google.com`, `ldoceonline.com`, `dict.cn`) | Fetches word definitions and pronunciation audio from enabled dictionary providers when the user inspects a word. |
| Content scripts (`<all_urls>`) | Scans visible English text locally on pages the user visits to highlight unfamiliar words and render the lookup card. |

### Data usage disclosures

- **Does the extension collect or transmit user data?** Declare that vocabulary lists, saved contexts, and dictionary lookups stay local or are sent only to user-selected dictionary and backup providers, with no developer telemetry or sale of user data.
- **Remote code:** Select **No, I am not using remote code**. All extension scripts are bundled inside `release.zip`.

## 4. Automated publishing via GitHub Actions (Chrome Web Store API v2)

Pushing a `v*` tag (or dispatching `.github/workflows/main.yml` with `publish_to_cws: true`) builds the extension zip, publishes the GitHub Release, and automatically uploads and submits the package to Chrome Web Store via Chrome Web Store API v2 using keyless GitHub OIDC Workload Identity Federation.

Required GitHub Actions repository variables:

- `CWS_PUBLISHER_ID`: Chrome Web Store Publisher ID (UUID from Developer Dashboard **Account**)
- `CWS_EXTENSION_ID`: Chrome Web Store Item / Extension ID
- `CWS_SERVICE_ACCOUNT`: Google Cloud Service Account email linked in Chrome Web Store Developer Dashboard → **Account** → **Service account**
- `CWS_WIF_PROVIDER`: Full Workload Identity Provider resource name (`projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/<POOL>/providers/<PROVIDER>`)
