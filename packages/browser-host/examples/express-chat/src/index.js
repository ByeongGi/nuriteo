import { createApp } from "./app.js";
import { Hub } from "./hub.js";
import { loadSecret, Store } from "./store.js";
import { createTokens } from "./tokens.js";

const directory = new URL("../data/", import.meta.url);
// 서명 키는 프로젝트와 함께 저장되거나 공유되지 않게 node_modules 안에 둡니다.
const secrets = new URL("../node_modules/.cache/express-chat/", import.meta.url);
const store = await Store.open(directory);
const tokens = createTokens(process.env.CHAT_SECRET || (await loadSecret(secrets)));
const hub = new Hub();

const port = Number(process.env.PORT) || 3000;
const server = createApp({ store, tokens, hub }).listen(port, (error) => {
  if (error) throw error;
  console.log(`채팅 서버: http://localhost:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    // 스트림을 먼저 끝내야 server.close가 마칩니다. 쓰던 파일도 기다립니다.
    hub.close();
    server.close(async () => {
      await store.flush();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
