import 'dotenv/config';
import { ActivityType, Client, Events, Routes } from 'discord.js';

const token = process.env.BOT_TOKEN?.trim();
const STATUS_TEXT = 'Reimaging your server.';
const DISPLAY_NAME = 'Reimagined Automations';

if (!token) {
  console.error('[FATAL] BOT_TOKEN is not set. Add it to .env and restart.');
  process.exit(1);
}

const client = new Client({ intents: [] });

function applyStatus() {
  client.user.setPresence({
    status: 'online',
    activities: [
      {
        type: ActivityType.Custom,
        name: STATUS_TEXT,
        state: STATUS_TEXT,
      },
    ],
  });
}

client.on(Events.ClientReady, async (readyClient) => {
  applyStatus();

  try {
    await readyClient.rest.patch(Routes.user(), {
      body: { global_name: DISPLAY_NAME },
    });
  } catch (error) {
    console.warn(`[WARN] Could not set display name: ${error.message}`);
  }

  console.log(`[READY] Logged in as ${readyClient.user.tag}. Status: ${STATUS_TEXT}`);
});

client.on(Events.ShardResume, () => {
  applyStatus();
});

client.login(token).catch((error) => {
  console.error('[FATAL] Login failed:', error.message);
  process.exit(1);
});
