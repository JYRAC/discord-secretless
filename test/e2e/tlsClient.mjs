// 実物の discord.js を別プロセスで動かす（NODE_EXTRA_CA_CERTS の有無で TLS 検証が効くことを見るため）。
import { Client, GatewayIntentBits, Events } from 'discord.js';
const client = new Client({ intents: [GatewayIntentBits.Guilds], rest: { api: process.env.API } });
const timer = setTimeout(() => { console.log('TIMEOUT'); process.exit(3); }, Number(process.env.WAIT_MS ?? 15000));
client.once(Events.ClientReady, async () => {
  console.log(`READY ${client.user.username}`);
  clearTimeout(timer);
  await client.destroy();
  process.exit(0);
});
client.login(process.env.TOKEN ?? 'dummy.dummy.dummy').catch((e) => { console.log(`FAIL ${e.code ?? e.message}`); process.exit(2); });
