# Privacy policy for ReFlow - Learn English Vocabulary

Last updated: 2026-12-08

ReFlow - Learn English Vocabulary is a browser extension that highlights unfamiliar English words on web pages and shows dictionary definitions. The developer does not operate a backend server and does not collect, sell, or share your personal data.

## Data stored in your browser

The extension stores the following data locally using Chrome storage APIs (`chrome.storage.local` and `chrome.storage.sync`):

- Words that you mark as known or unfamiliar.
- Example sentences, page titles, and page URLs for contexts that you choose to save.
- Extension settings, including vocabulary levels, excluded sites, and dictionary tab preferences.
- Optional credentials that you manually enter, such as a GitHub personal access token, a Gist ID, an OpenAI API key, or a custom OpenAI API proxy URL (your OpenAI API key and custom proxy endpoint are stored only in `chrome.storage.local` and are excluded from sync and backup exports).
- Bundled offline dictionary indexes parsed inside the browser.

This data stays in your browser profile unless you turn on a backup integration.

## Web page access

ReFlow - Learn English Vocabulary runs a content script on web pages to scan visible English words and highlight terms above your selected vocabulary level. Page text is processed inside your browser. The extension does not send your browsing history or full page contents to the developer.

## Network requests to third-party services

The extension contacts external services only to perform actions that you request:

- **Dictionary lookups.** When you hover over or inspect a word, the extension fetches definitions or audio from enabled dictionary providers (`collinsdictionary.com`, `google.com`, `ldoceonline.com`, and `dict.cn`). Only the queried word is sent.
- **Google Drive backup (optional).** If you enable Google Drive sync, the extension requests the `https://www.googleapis.com/auth/drive.file` scope through Chrome Identity and reads or writes only its own backup file in your Google Drive.
- **GitHub Gist backup (optional).** If you enter a GitHub token and enable Gist sync, the extension sends your vocabulary backup to `api.github.com` under your GitHub account.
- **OpenAI explanations (optional).** If you enter an OpenAI API key and enable the OpenAI dictionary tab, the extension sends the selected word and its sentence context to `api.openai.com` or your configured proxy URL.
- **External links and favicons.** Clicking external links opens `filmot.com`, `mozilla.github.io`, `app.flowoss.com`, or `github.com`. Saved word contexts may load site icons from `s2.googleusercontent.com`.

Each third-party provider handles requests under its own privacy policy.

## Data sharing and limited use

ReFlow - Learn English Vocabulary does not use advertising networks, tracking scripts, or third-party analytics. Data obtained from Google APIs is used only to back up and restore your own vocabulary list inside the extension, in accordance with the Chrome Web Store User Data Policy and Google API Services User Data Policy, including the Limited Use requirements.

## Deleting your data

You can clear saved words, settings, and tokens at any time from the extension options page, or by uninstalling the extension from Chrome. If you enabled Google Drive or GitHub Gist sync, delete the backup file from your Google Drive or GitHub Gist directly.

## Contact

Report privacy questions or issues at https://github.com/AsIsacy/ReFlow/issues.
