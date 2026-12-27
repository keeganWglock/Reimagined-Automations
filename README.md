# Reimagined Designs bot

The bot runs directly from TypeScript. Source files include purpose, edit, and stability notes at the top, plus comments beside their functions and important branches.

| Path | Contents |
| --- | --- |
| `src/index.ts` | Discord client startup and top-level event routing |
| `src/core/` | Server configuration, persisted state, shared UI, emojis, and policy text |
| `src/features/` | Dashboard, affiliates, welcome, support, verification, and utility commands |
| `src/commerce/` | Package marketplace, credits, and Roblox payment calls |
| `src/embeds/` | Saved embed editor, rendering, storage, and support layouts |
| `src/integrations/` | Dock API client |
| `assets/` | Images and emoji files used by panels |
| `data/` | Runtime JSON written by the bot; keep it when updating source |
| `.env` | Local credentials and integration settings; never commit it |

`npm run dev` watches TypeScript, `npm start` runs it once, and `npm test` runs behavior tests. `npm run check` checks source and tests with stricter indexed-access and unused-code rules; `npm run build` checks the source without generating JavaScript. Install production dependencies with `npm ci --omit=dev`; `tsx` is a runtime dependency.

Run `npm run format` after editing TypeScript. `npm run format:check` checks spacing and line wrapping; deployment runs that check before restarting the VPS bot.

To upload local code to the current VPS and restart `Reimagined-Live`, run `./deploy.sh` from this folder. It backs up the prior source, checks the bot locally and on the VPS, and leaves the VPS `.env` and `data/` directory in place.

Stability labels in each source header describe the impact of a change. They are review guidance, not a claim that live Discord or payment flows have been tested locally.

## Diagnose a live problem

Run `npm run diagnose` on the VPS in `/root/Reimagined-Automations`. It reports whether credentials are configured, whether package templates and assets exist, and how many payment shirts are free. It prints no credential values or customer messages. For a local check, run the same command in VS Code's terminal.

Set `DEBUG_SCOPES=package,support` in the VPS `.env` and restart PM2 to log one JSON line per important checkout or ticket step. Match `interactionId`, `orderId`, or `ticketId` across lines. Available scopes are listed in `src/core/debug.ts`. To inspect recent output, run `pm2 logs Reimagined-Live --lines 100 --nostream`. Clear `DEBUG_SCOPES` and restart when the extra events are no longer needed.

For checkout failures, find `shirt_pool_checked` to see how many shirts are active, retired, unclosed, or invalid. The following `checkout_failed` event gives the failed phase and a stable error code. For support closures, `close_failed` shows whether the bot stopped at the transcript, private log, owner DM, or channel deletion. These logs omit request bodies, API keys, cookies, transcript URLs, and customer message text.

The module headers identify each file's purpose, edit location, stability, data files, and first debugging check. Function comments mark state changes and external calls. Credentials remain in `.env` or ignored `data/` files and should never be copied into logs or source.

## Roblox cookie recovery

The bot uses a saved cookie if present, then falls back to `ROBLOX_COOKIE` from `.env` (or the older `ROBLOX_SECURITY_COOKIE` name). If no cookie is present or authenticated Roblox checks fail, it DMs the configured owner in `src/core/config.ts` with an update button. A replacement submitted through that DM is checked against Roblox and saved to the ignored `data/roblox-cookie.txt` file with owner-only permissions. That saved value takes precedence on future restarts. Do not put a cookie in source code or commit `data/`.
