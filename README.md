# Quanta 0.99

A self-hosted study whiteboard for handwriting, maths and live collaboration. Work through a problem in ink, annotate a PDF with a classmate, or ask the AI tutor for the next hint.

[Try the browser demo](https://real-kijmoshi.github.io/quanta/app/) · [User guide](docs/GUIDE.md) · [Self-hosting](docs/SELF_HOSTING.md) · [Changelog](CHANGELOG.md)

## Run from this checkout

Use Node.js 22 or newer.

```sh
npm ci --ignore-scripts
npm start
```

Open [localhost:4173](http://localhost:4173). The server saves boards locally as JSON. The [installation guide](docs/GUIDE.md#quick-start) also covers packaged releases. The browser demo stores work in that browser and does not provide live collaboration.

## Start a study session

| Goal | How |
| --- | --- |
| Write or sketch | Press **P** for pen, **M** for highlighter and **E** for eraser. Recent pen settings are available on the ink bar. |
| Work through a handout | Choose **PDF** on an empty board, then annotate the pages. |
| Get a hint | Select a card and press **Shift+A**. Tutor mode can read the board but cannot edit it. |
| Study together | Choose **Share** and create an invitation. Participants see each other’s cursors and pen strokes live. |
| Review material | Press **Ctrl+K** and search for flashcards, a quiz or a mind map. |

AI is optional. Configure a [provider](docs/GUIDE.md#ai-and-agents) before using it. The provider receives chat text and a board summary beyond the selected card. The tutor cannot read raw handwriting. Switch to Board assistant only when you want it to edit cards.

Use **More** for less frequent tools, **Ctrl+K** for commands and **?** for shortcuts. For group study, see [sharing and access](docs/GUIDE.md#sharing) before sending invitations. Keep the owner URL private.

## Repository

| Directory | Contents |
| --- | --- |
| [client](client/) | Whiteboard, pen input, notebooks and interface themes |
| [server](server/) | Local storage, live sessions, AI providers and HTTP API |
| [shared](shared/) | Common document and search logic |
| [bin](bin/) · [scripts](scripts/) | CLI, builds, backups and maintenance |
| [tests](tests/) | Automated checks and browser scenarios |
| [site](site/) · [deploy](deploy/) | Website and hosting configuration |
| [docs](docs/) | [Development](docs/DEVELOPMENT.md), [backups](docs/LOCAL_RELEASE.md) and [hosting](docs/SELF_HOSTING.md) |

Run `npm test` for the core suite and `npm run test:browser` for [Chromium checks](CONTRIBUTING.md#browser-checks).

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
