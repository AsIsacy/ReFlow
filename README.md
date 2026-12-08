<p align="center">
   <br/>
   <img width="128px" src="./public/icon.png" alt="ReFlow - VocabularyLearning icon" />
   <h3 align="center">ReFlow - VocabularyLearning</h3>
   <p align="center">Highlight and learn unfamiliar English words on any web page.</p>
</p>

## How it works

ReFlow - VocabularyLearning highlights unfamiliar English words on web pages and YouTube subtitles. Hover over a highlighted word to open the dictionary card, save its sentence context, or mark the word as known so it is no longer highlighted.

<img style="max-width: 100%;" src="./screenshots/store-highlight.png" alt="In-page vocabulary highlighting and lookup" />

## Filter by vocabulary level

Choose which vocabulary levels to highlight on the extension options page (for example, skip words below CET-6).

<img style="max-width: 100%;" src="./screenshots/store-options.png" alt="Vocabulary level filters and extension settings" />

## Manage words and saved contexts

Review saved words and sentence contexts in the extension options page or Side Panel.

<img style="max-width: 100%;" src="./screenshots/store-words.png" alt="Saved words and contexts manager" />

## Mark words faster with Zen mode

1. Click the extension icon on the toolbar, then click **Toggle Zen mode**.
2. Hold `Cmd` (or `Win`) and click words you want to keep highlighted.
3. Click **Set all words as known** to mark all remaining words on the page as known.

## Keyboard shortcuts

- `Tab` switches dictionary tabs.
- `Right Arrow` switches to the next dictionary tab.
- `Left Arrow` switches to the previous dictionary tab.
- `Down Arrow` scrolls down inside the dictionary panel.
- `Up Arrow` scrolls up inside the dictionary panel.
- `Esc` closes the dictionary panel or exits Zen mode.
- `a` marks the current word as known while the card is open.
- `s` saves the current sentence context while the card is open.
- Hold `z` and click the middle mouse button to mark a word as known without opening the card.
- `Option` (or `Alt`) + double-click marks a word as unknown and opens the card immediately.

## Build and package

```bash
pnpm install
pnpm zip
```

`pnpm zip` builds the extension into `build/` and packages a Chrome Web Store archive at `release.zip`.

## Documentation

- [Privacy policy](./PRIVACY.md)
- [Chrome Web Store submission guide](./docs/chrome-web-store.md)

## Credits

Forked from [word-hunter](https://github.com/sapjax/word-hunter).
