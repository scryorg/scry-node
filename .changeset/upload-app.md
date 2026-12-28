---
"@scrymore/scry-deployer": minor
---

New command `scry upload-app` and new option `scry upload --include-app`: send the iOS app of an Expo project, with its on-device Storybook, so its stories can run live on the Scry story page. It is off unless you ask for it, because it sends the project's compiled JavaScript, images and fonts to Scry. If the app cannot be sent with `--include-app`, the capture is still uploaded and you see a warning.
