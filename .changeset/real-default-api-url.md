---
"@scrymore/scry-deployer": patch
---

Commands run with no API address set now go to the Scry upload service. Before, `import`, `upload`, `analyze`, `upload-images` and the default deploy fell back to a made-up address (`api.default-service.com`) and failed with `ENOTFOUND`; only `init` had the right one. Older versions could also save that address in `.storybook-deployer.json`, so the CLI now ignores it wherever it is set, prints a warning, and uses the upload service instead. An address you set yourself with `--api-url`, `SCRY_API_URL` or the config file is used as before.
